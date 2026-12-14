// Weapon-pack commands: what is inside a drawable / texture dictionary, and which weapons the user's own game has.
//
//   ydr-info     --in x.ydr                       skeleton bones, textures the shaders reference, embedded textures, LODs
//   ytd-info     --in x.ytd                       texture names, sizes, formats
//   game-weapons --game <GTA V folder> --out catalog.json [--gen auto|legacy|gen9]
//                                                 reads weapons*.meta and weaponcomponents*.meta from the game's archives
//                                                 (CodeWalker's RpfManager, keys from the game's own executable) and writes a
//                                                 catalog: every weapon with its model, attach points (bone + components),
//                                                 every component with its model, which .ydr / _hi.ydr / .ytd / +hi.ytd
//                                                 files the game has for each model, and the bones of each weapon model.
//
// Same protocol as Program.cs: one JSON object on the last line of stdout. Progress for the long scan goes to stderr.

using System.Text;
using System.Text.Json;
using System.Xml;
using CodeWalker.GameFiles;

namespace VfxForge.YptBridge;

internal static class WeaponConverter
{
    private const long MaxYtdBytes = 256L * 1024 * 1024;
    private const long MaxMetaBytes = 64L * 1024 * 1024;
    private const int MaxNames = 4096;

    // ------------------------------------------------------------------ ydr-info

    public static object YdrInfo(string input)
    {
        var path = Program.ExistingFile(input);
        if (!path.EndsWith(".ydr", StringComparison.OrdinalIgnoreCase))
            throw new BridgeException("bad_argument", "Input file name must end with .ydr.");
        var info = new FileInfo(path);
        if (info.Length > YdrConverter.MaxInputBytes)
            throw new BridgeException("too_large", $"The file is {info.Length / (1024 * 1024)} MiB; the limit is {YdrConverter.MaxInputBytes / (1024 * 1024)} MiB.");
        using var watchdog = Watchdog.Start(TimeSpan.FromSeconds(90));
        var bytes = File.ReadAllBytes(path);
        var loaded = YdrConverter.LoadYdr(bytes);
        YdrConverter.LoadKnownNames();
        var d = loaded.Drawable;
        var desc = DescribeDrawable(d);
        return new
        {
            ok = true,
            name = Clean(d.Name),
            bytes = bytes.Length,
            gen = loaded.Gen9 ? "gen9" : "legacy",
            resourceVersion = loaded.ResourceVersion,
            hasSkeleton = d.Skeleton != null,
            bones = desc.Bones,
            lods = desc.Lods,
            shaders = desc.Shaders,
            referencedTextures = desc.Referenced,
            embeddedTextures = desc.Embedded,
            warnings = loaded.Warnings,
        };
    }

    internal sealed record DrawableDescription(object[] Bones, string[] Lods, object[] Shaders, string[] Referenced, object[] Embedded);

    internal static DrawableDescription DescribeDrawable(DrawableBase d)
    {
        var bones = (d.Skeleton?.Bones?.Items ?? Array.Empty<Bone>())
            .Take(MaxNames)
            .Select(b => (object)new { name = Clean(b.Name), tag = (int)b.Tag, parent = (int)b.ParentIndex })
            .ToArray();

        var lods = new List<string>();
        var m = d.DrawableModels;
        if (m?.High?.Length > 0) lods.Add("high");
        if (m?.Med?.Length > 0) lods.Add("med");
        if (m?.Low?.Length > 0) lods.Add("low");
        if (m?.VLow?.Length > 0) lods.Add("vlow");

        var embedded = d.ShaderGroup?.TextureDictionary?.Textures?.data_items ?? Array.Empty<Texture>();
        var embeddedNames = new HashSet<string>(embedded.Where(t => t?.Name != null).Select(t => t.Name.ToLowerInvariant()));
        var referenced = new SortedSet<string>(StringComparer.Ordinal);
        var shaders = new List<object>();
        foreach (var s in d.ShaderGroup?.Shaders?.data_items ?? Array.Empty<ShaderFX>())
        {
            if (s == null) continue;
            var textures = new List<object>();
            var ps = s.ParametersList;
            if (ps?.Parameters != null)
            {
                for (int i = 0; i < ps.Parameters.Length; i++)
                {
                    var p = ps.Parameters[i];
                    if (p == null || p.DataType != 0 || p.Data is not TextureBase tb || string.IsNullOrEmpty(tb.Name)) continue;
                    var tname = Clean(tb.Name).ToLowerInvariant();
                    var param = ps.Hashes != null && i < ps.Hashes.Length ? ps.Hashes[i].ToString() : "";
                    referenced.Add(tname);
                    textures.Add(new { parameter = param, texture = tname, embedded = embeddedNames.Contains(tname) });
                }
            }
            if (shaders.Count < MaxNames) shaders.Add(new { name = s.Name.ToString(), textures });
        }
        var emb = embedded.Where(t => t != null).Take(MaxNames).Select(t => (object)new
        {
            name = Clean(t.Name).ToLowerInvariant(),
            width = (int)t.Width,
            height = (int)t.Height,
            format = t.Format.ToString(),
        }).ToArray();
        return new DrawableDescription(bones, lods.ToArray(), shaders.ToArray(), referenced.Take(MaxNames).ToArray(), emb);
    }

    // ------------------------------------------------------------------ ytd-info

    public static object YtdInfo(string input)
    {
        var path = Program.ExistingFile(input);
        if (!path.EndsWith(".ytd", StringComparison.OrdinalIgnoreCase))
            throw new BridgeException("bad_argument", "Input file name must end with .ytd.");
        if (new FileInfo(path).Length > MaxYtdBytes)
            throw new BridgeException("too_large", $"The file is larger than {MaxYtdBytes / (1024 * 1024)} MiB.");
        var data = File.ReadAllBytes(path);
        if (data.Length < 16 || BitConverter.ToUInt32(data, 0) != 0x37435352)
            throw new BridgeException("not_ytd", "The file does not start with an RSC7 resource header; it is not a texture dictionary (.ytd).");
        int version = BitConverter.ToInt32(data, 4);
        if (version != 13 && version != 5)
            throw new BridgeException("unsupported_version", $"RSC7 version {version} is not a texture dictionary (expected 13 for legacy or 5 for gen9).");
        RpfManager.IsGen9 = version == 5;
        var ytd = new YtdFile();
        ytd.Load(data);
        var textures = ytd.TextureDict?.Textures?.data_items;
        if (ytd.TextureDict == null || textures == null)
            throw new BridgeException("parse_failed", "The texture dictionary could not be parsed or contains no textures.");
        return new
        {
            ok = true,
            bytes = data.Length,
            gen = version == 5 ? "gen9" : "legacy",
            resourceVersion = version,
            textures = textures.Where(t => t != null).Take(MaxNames).Select(t => new
            {
                name = Clean(t.Name).ToLowerInvariant(),
                width = (int)t.Width,
                height = (int)t.Height,
                mipLevels = (int)t.Levels,
                format = t.Format.ToString(),
            }).ToArray(),
        };
    }

    // ------------------------------------------------------------------ game-weapons

    private sealed class WeaponDef
    {
        public string Name = "";
        public string Model = "";
        public string Source = "";
        public int Priority;
        public List<(string Bone, List<string> Components)> AttachPoints = new();
    }

    private sealed class ComponentDef
    {
        public string Name = "";
        public string Model = "";
        public string Type = "";
        public string Source = "";
        public int Priority;
    }

    /// `noKeys` is for the test-suite only: a folder of unencrypted (OPEN) archives can be scanned without a game executable.
    public static object GameWeapons(string game, string output, string genOption, bool noKeys)
    {
        var dir = Path.GetFullPath(game);
        if (!Directory.Exists(dir))
            throw new BridgeException("not_found", $"The folder '{dir}' does not exist.");
        var outPath = Program.OutputFile(output, ".json");
        string? legacyExe = FindFile(dir, "gta5.exe");
        string? gen9Exe = FindFile(dir, "gta5_enhanced.exe");
        bool gen9 = genOption switch
        {
            "legacy" => false,
            "gen9" => true,
            "auto" => gen9Exe != null && legacyExe == null,
            _ => throw new BridgeException("bad_argument", "--gen must be auto, legacy or gen9."),
        };
        var exe = gen9 ? gen9Exe : legacyExe;
        if (!noKeys)
        {
            if (exe == null)
                throw new BridgeException("not_game_folder", $"'{dir}' does not contain {(gen9 ? "GTA5_Enhanced.exe" : "GTA5.exe")}. Choose the folder GTA V is installed in (the one with GTA5.exe).");
            Progress("Reading the archive keys from " + Path.GetFileName(exe) + "...");
            // GenerateV2 finds the AES key inside the executable; passing it to LoadFromPath as a key skips its own file
            // lookup (which joins paths with a backslash) and derives the remaining keys from CodeWalker's bundled data.
            GTA5Keys.GenerateV2(File.ReadAllBytes(exe), null);
            if (GTA5Keys.PC_AES_KEY == null)
                throw new BridgeException("keys_not_found", $"The archive key could not be found in {Path.GetFileName(exe)}. Is it the game's own, unmodified executable?");
            GTA5Keys.LoadFromPath(dir, gen9, Convert.ToBase64String(GTA5Keys.PC_AES_KEY));
        }

        var errors = new List<string>();
        var rpfman = new RpfManager();
        // the user's own OpenIV-style mods must not be read as the game's data
        rpfman.ExcludePaths = new[] { "mods\\", "mods/" };
        Progress("Scanning the game archives (this takes a while)...");
        rpfman.Init(dir, gen9, s => { }, e => { if (errors.Count < 50) errors.Add(FirstLine(e)); }, rootOnly: false, buildIndex: false);

        var weapons = new Dictionary<string, WeaponDef>(StringComparer.OrdinalIgnoreCase);
        var components = new Dictionary<string, ComponentDef>(StringComparer.OrdinalIgnoreCase);
        var files = new Dictionary<string, (RpfFile Rpf, RpfFileEntry Entry, int Priority)>(StringComparer.Ordinal);
        var metaFiles = new List<object>();
        var warnings = new List<string>();
        int conflicts = 0;

        foreach (var rpf in rpfman.AllRpfs)
        {
            if (rpf.AllEntries == null) continue;
            foreach (var e in rpf.AllEntries)
            {
                if (e is not RpfFileEntry fe) continue;
                // the entry path includes the archive chain, e.g. update\update.rpf\common\data\ai\weapons.meta
                var where = Relative(dir, fe.Path ?? fe.NameLower ?? "");
                if (where.StartsWith("mods/", StringComparison.OrdinalIgnoreCase)) continue;
                var name = fe.NameLower ?? "";
                if (name.EndsWith(".ydr", StringComparison.Ordinal) || name.EndsWith(".ytd", StringComparison.Ordinal))
                {
                    int pr = Priority(where);
                    if (!files.TryGetValue(name, out var prev) || pr > prev.Priority)
                        files[name] = (rpf, fe, pr);
                    continue;
                }
                if (!name.EndsWith(".meta", StringComparison.Ordinal) || !name.Contains("weapon")) continue;
                if (fe is RpfBinaryFileEntry be && be.FileUncompressedSize > MaxMetaBytes)
                {
                    warnings.Add($"{where}: larger than {MaxMetaBytes / (1024 * 1024)} MiB, skipped.");
                    continue;
                }
                var data = rpf.ExtractFile(fe);
                if (data == null)
                {
                    warnings.Add($"{where}: could not be extracted ({FirstLine(rpf.LastError ?? "unknown error")}).");
                    continue;
                }
                var parsed = ParseMeta(data, where, Priority(where), weapons, components, ref conflicts);
                if (parsed != null) metaFiles.Add(parsed);
            }
        }

        if (metaFiles.Count == 0)
            throw new BridgeException("no_weapon_data", "No weapons.meta or weaponcomponents.meta could be read from this folder" +
                (errors.Count > 0 ? $" ({errors.Count} archive errors, first: {errors[0]})" : "") + ". Is it the GTA V installation folder?");
        if (weapons.Count == 0)
            warnings.Add("Weapon metadata files were found but no CWeaponInfo entries could be read from them; the file layout may differ from what this version expects.");
        if (conflicts > 0)
            warnings.Add($"{conflicts} weapon or component definitions appear more than once with different models; the definition from the highest-priority archive (update > patch DLC > DLC > base) was kept.");

        object FilesOf(string model) => new
        {
            ydr = files.ContainsKey(model + ".ydr"),
            hiYdr = files.ContainsKey(model + "_hi.ydr"),
            ytd = files.ContainsKey(model + ".ytd"),
            hiYtd = files.ContainsKey(model + "+hi.ytd"),
        };

        Progress($"Reading the skeletons of {weapons.Count} weapon models...");
        var weaponList = new List<object>();
        foreach (var w in weapons.Values.OrderBy(w => w.Name, StringComparer.Ordinal))
        {
            string[]? bones = null;
            string? bonesError = null;
            string? gen = null;
            if (w.Model.Length > 0 && files.TryGetValue(w.Model + ".ydr", out var f) && f.Entry is RpfResourceFileEntry re)
            {
                try
                {
                    var data = f.Rpf.ExtractFile(re) ?? throw new Exception(f.Rpf.LastError ?? "extract failed");
                    RpfManager.IsGen9 = gen9;
                    var ydr = new YdrFile();
                    ydr.Load(data, re);
                    if (ydr.Drawable == null) throw new Exception("CodeWalker could not read the drawable");
                    bones = (ydr.Drawable.Skeleton?.Bones?.Items ?? Array.Empty<Bone>()).Select(b => Clean(b.Name)).Take(MaxNames).ToArray();
                    gen = re.Version == 159 || re.Version == 154 ? "gen9" : re.Version == 165 ? "legacy" : $"version {re.Version}";
                }
                catch (Exception ex)
                {
                    bonesError = FirstLine(ex.Message);
                }
            }
            weaponList.Add(new
            {
                name = w.Name,
                model = w.Model,
                source = w.Source,
                files = w.Model.Length > 0 ? FilesOf(w.Model) : null,
                modelResource = gen,
                bones,
                bonesError,
                attachPoints = w.AttachPoints.Select(a => new { bone = a.Bone, components = a.Components }).ToArray(),
            });
        }
        var componentList = components.Values.OrderBy(c => c.Name, StringComparer.Ordinal).Select(c => new
        {
            name = c.Name,
            model = c.Model,
            type = c.Type,
            source = c.Source,
            files = c.Model.Length > 0 ? FilesOf(c.Model) : null,
        }).ToArray();

        var catalog = new
        {
            format = "vfxforge-weapon-catalog",
            formatVersion = 1,
            generator = "vfxforge-ypt-bridge game-weapons " + (typeof(Program).Assembly.GetName().Version?.ToString(3) ?? "0.0.0"),
            codewalkerCore = typeof(RpfManager).Assembly.GetName().Version?.ToString() ?? "unknown",
            game = dir,
            gen = gen9 ? "gen9" : "legacy",
            executable = exe == null ? null : Path.GetFileName(exe),
            scannedArchives = rpfman.AllRpfs.Count,
            metaFiles,
            weapons = weaponList,
            components = componentList,
            warnings,
            archiveErrors = errors,
        };
        var json = JsonSerializer.SerializeToUtf8Bytes(catalog, new JsonSerializerOptions { WriteIndented = true });
        Program.AtomicWrite(outPath, json);
        return new
        {
            ok = true,
            output = outPath,
            gen = gen9 ? "gen9" : "legacy",
            scannedArchives = rpfman.AllRpfs.Count,
            metaFiles = metaFiles.Count,
            weapons = weaponList.Count,
            components = componentList.Length,
            warnings,
            archiveErrors = errors.Count,
        };
    }

    /// Reads one weapons*.meta / weaponcomponents*.meta. The layout is read tolerantly: any <Item type="CWeaponInfo"> with
    /// a <Name> and an optional <Model>; its <AttachPoints> items with <AttachBone> and <Components>/<Item>/<Name>; and any
    /// <Item type="CWeaponComponent…Info"> with <Name> and <Model>. Element names are those in CodeWalker's MetaNames list.
    private static object? ParseMeta(byte[] data, string where, int priority, Dictionary<string, WeaponDef> weapons,
        Dictionary<string, ComponentDef> components, ref int conflicts)
    {
        XmlDocument doc;
        try
        {
            var text = Encoding.UTF8.GetString(data).TrimStart('﻿', '\0', ' ', '\r', '\n', '\t');
            if (!text.StartsWith("<", StringComparison.Ordinal)) return null; // binary (PSO/RBF) metadata is not read
            doc = new XmlDocument { XmlResolver = null };
            var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = MaxMetaBytes };
            using var reader = XmlReader.Create(new StringReader(text), settings);
            doc.Load(reader);
        }
        catch (Exception)
        {
            return new { path = where, kind = "unreadable", weapons = 0, components = 0 };
        }
        var root = doc.DocumentElement?.Name ?? "";
        int w = 0, c = 0;
        if (root == "CWeaponInfoBlob")
        {
            foreach (XmlElement item in doc.GetElementsByTagName("Item"))
            {
                if (item.GetAttribute("type") != "CWeaponInfo") continue;
                var name = ChildText(item, "Name");
                if (string.IsNullOrEmpty(name)) continue;
                var def = new WeaponDef { Name = name.ToUpperInvariant(), Model = ChildText(item, "Model")?.ToLowerInvariant() ?? "", Source = where, Priority = priority };
                if (item["AttachPoints"] is XmlElement ap)
                {
                    foreach (XmlNode pn in ap.ChildNodes)
                    {
                        if (pn is not XmlElement point || point.Name != "Item") continue;
                        var bone = ChildText(point, "AttachBone") ?? "";
                        var comps = new List<string>();
                        if (point["Components"] is XmlElement ce)
                            foreach (XmlNode cn in ce.ChildNodes)
                                if (cn is XmlElement ci && ci.Name == "Item" && ChildText(ci, "Name") is { Length: > 0 } cname)
                                    comps.Add(cname.ToUpperInvariant());
                        def.AttachPoints.Add((bone, comps));
                    }
                }
                w++;
                if (weapons.TryGetValue(def.Name, out var prev))
                {
                    if (prev.Model != def.Model) conflicts++;
                    if (prev.Priority > priority) continue;
                }
                weapons[def.Name] = def;
            }
            return new { path = where, kind = "weapons", weapons = w, components = 0 };
        }
        if (root == "CWeaponComponentInfoBlob")
        {
            foreach (XmlElement item in doc.GetElementsByTagName("Item"))
            {
                var type = item.GetAttribute("type");
                if (!type.StartsWith("CWeaponComponent", StringComparison.Ordinal) || !type.EndsWith("Info", StringComparison.Ordinal)) continue;
                var name = ChildText(item, "Name");
                if (string.IsNullOrEmpty(name)) continue;
                var def = new ComponentDef { Name = name.ToUpperInvariant(), Model = ChildText(item, "Model")?.ToLowerInvariant() ?? "", Type = type, Source = where, Priority = priority };
                c++;
                if (components.TryGetValue(def.Name, out var prev))
                {
                    if (prev.Model != def.Model) conflicts++;
                    if (prev.Priority > priority) continue;
                }
                components[def.Name] = def;
            }
            return new { path = where, kind = "components", weapons = 0, components = c };
        }
        return null;
    }

    /// Later content overrides earlier: the title update over DLC patches over DLC packs over the base archives.
    private static int Priority(string path)
    {
        var p = path.Replace('\\', '/').ToLowerInvariant();
        if (p.StartsWith("update/update.rpf", StringComparison.Ordinal) || p.Contains("/update.rpf/")) return 3;
        if (p.Contains("dlcpacks/patch")) return 2;
        if (p.Contains("dlcpacks/")) return 1;
        return 0;
    }

    private static string? ChildText(XmlElement e, string name)
    {
        foreach (XmlNode n in e.ChildNodes)
            if (n is XmlElement c && c.Name == name) return c.InnerText.Trim();
        return null;
    }

    private static string? FindFile(string dir, string nameLower)
    {
        foreach (var f in Directory.EnumerateFiles(dir))
            if (Path.GetFileName(f).ToLowerInvariant() == nameLower) return f;
        return null;
    }

    private static string Relative(string root, string path)
    {
        var full = path.Replace('\\', '/');
        var r = root.Replace('\\', '/').TrimEnd('/') + "/";
        return full.StartsWith(r, StringComparison.OrdinalIgnoreCase) ? full[r.Length..] : full;
    }

    private static void Progress(string s) => Console.Error.WriteLine(s);

    private static string Clean(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder();
        foreach (var ch in s)
        {
            if (sb.Length >= 200) break;
            sb.Append(char.IsControl(ch) ? '?' : ch);
        }
        return sb.ToString();
    }

    private static string FirstLine(string s)
    {
        var line = s.Split('\n')[0].Trim();
        return line.Length > 300 ? line[..300] + "..." : line;
    }
}
