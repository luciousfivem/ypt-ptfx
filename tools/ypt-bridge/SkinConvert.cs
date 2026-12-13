// Weapon-skin commands: texture dictionaries (.ytd) and RPF inspection, for the VFXForge skin toolkit.
//
//   ytd2xml  --in x.ytd --out folder/x.ytd.xml            texture dictionary -> CodeWalker XML + one .dds per texture
//   xml2ytd  --in x.ytd.xml --out x.ytd [--gen legacy|gen9]  XML + .dds files beside it -> .ytd, then read back and
//                                                          compared texture by texture (names, sizes, formats, pixel data)
//   rpf-list --in x.rpf                                    CodeWalker's own RPF reader on an archive (used as the oracle
//                                                          for VFXForge's RPF writer); every .ytd and .ydr inside is loaded too
//
// Same protocol as Program.cs: one JSON object on the last line of stdout.

using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using CodeWalker.GameFiles;

namespace VfxForge.YptBridge;

internal static class SkinConverter
{
    private const long MaxYtdBytes = 256L * 1024 * 1024;
    private const long MaxRpfBytes = 1024L * 1024 * 1024;

    // A texture name becomes a file name (<name>.dds) next to the XML. Names come from untrusted files, so anything
    // that could leave the folder or confuse the file system is refused instead of written.
    private static readonly Regex SafeTextureName = new("^[A-Za-z0-9_][A-Za-z0-9_.+\\- ]{0,127}$", RegexOptions.CultureInvariant);

    public static object YtdToXml(string input, string output)
    {
        var ytdPath = Program.ExistingFile(input);
        var outPath = Program.OutputFile(output, ".xml");
        var data = ReadCapped(ytdPath, MaxYtdBytes);
        var (version, gen9) = ResourceVersion(data, "not_ytd", "a texture dictionary (.ytd)");
        if (version != 13 && version != 5)
            throw new BridgeException("unsupported_version", $"RSC7 version {version} is not a texture dictionary (expected 13 for legacy or 5 for gen9).");
        RpfManager.IsGen9 = gen9;
        var ytd = new YtdFile();
        ytd.Load(data);
        var textures = ytd.TextureDict?.Textures?.data_items;
        if (ytd.TextureDict == null || textures == null)
            throw new BridgeException("parse_failed", "The texture dictionary could not be parsed or contains no textures.");
        foreach (var t in textures)
        {
            if (t.Name == null || !SafeTextureName.IsMatch(t.Name) || t.Name.Contains(".."))
                throw new BridgeException("unsafe_name", $"Texture name '{t.Name}' cannot be used as a file name; refusing to extract.");
        }
        var folder = Path.GetDirectoryName(outPath)!;
        var xml = YtdXml.GetXml(ytd, folder);
        Program.AtomicWrite(outPath, new UTF8Encoding(false).GetBytes(xml));
        var missing = textures.Where(t => !File.Exists(Path.Combine(folder, t.Name + ".dds"))).Select(t => t.Name).ToArray();
        if (missing.Length > 0)
            throw new BridgeException("dds_export_failed", "CodeWalker could not write a DDS file for: " + string.Join(", ", missing));
        return new { ok = true, output = outPath, gen = gen9 ? "gen9" : "legacy", resourceVersion = version, textures = Describe(textures, folder) };
    }

    public static object XmlToYtd(string input, string output, string gen)
    {
        var xmlPath = Program.ExistingFile(input);
        var outPath = Program.OutputFile(output, ".ytd");
        bool gen9 = gen switch
        {
            "gen9" => true,
            "legacy" => false,
            _ => throw new BridgeException("bad_argument", "--gen must be 'legacy' or 'gen9'."),
        };
        var xml = Program.ReadXmlSafely(xmlPath);
        RpfManager.IsGen9 = gen9;
        var folder = Path.GetDirectoryName(xmlPath)! + Path.DirectorySeparatorChar;
        var built = XmlYtd.GetYtd(xml, folder);
        var builtTextures = built?.TextureDict?.Textures?.data_items;
        if (built?.TextureDict == null || builtTextures == null || builtTextures.Length == 0)
            throw new BridgeException("not_ytd_xml", "The XML root is not a <TextureDictionary> with textures.");
        foreach (var t in builtTextures)
        {
            if (t.Name == null || !SafeTextureName.IsMatch(t.Name))
                throw new BridgeException("unsafe_name", $"Texture name '{t.Name}' is not allowed.");
            if (t.Data?.FullData == null || t.Data.FullData.Length == 0)
                throw new BridgeException("missing_texture", $"Texture '{t.Name}' has no pixel data (its .dds file was not found or not readable).");
        }
        var bytes = built.Save();
        if (bytes == null || bytes.Length < 16)
            throw new BridgeException("empty_output", "CodeWalker produced no data for this texture dictionary.");

        // Round trip: load the bytes we are about to write and compare every texture, pixel data included.
        // CodeWalker's reader sizes the smallest mip levels "tightly" (a 2x2 BC1 level as 2 bytes instead of one 8-byte
        // block), so it re-reads a few bytes less than a standard DDS mip chain holds. The full data is written; the
        // comparison therefore requires the re-read bytes to equal the written bytes exactly, and reports the unread tail.
        var back = new YtdFile();
        back.Load(bytes);
        var backTextures = back.TextureDict?.Textures?.data_items ?? Array.Empty<Texture>();
        var mismatches = new List<string>();
        var notes = new List<string>();
        foreach (var t in builtTextures)
        {
            var r = backTextures.FirstOrDefault(x => x.Name == t.Name);
            if (r == null) { mismatches.Add($"{t.Name}: missing after reload"); continue; }
            if (r.Width != t.Width || r.Height != t.Height || r.Levels != t.Levels || r.Format != t.Format)
            {
                mismatches.Add($"{t.Name}: wrote {t.Width}x{t.Height} {t.Levels} mips {t.Format} but read back {r.Width}x{r.Height} {r.Levels} mips {r.Format}");
                continue;
            }
            var written = t.Data.FullData;
            var reread = r.Data?.FullData ?? Array.Empty<byte>();
            if (reread.Length > written.Length || reread.Length == 0)
            {
                mismatches.Add($"{t.Name}: wrote {written.Length} data bytes but read back {reread.Length}");
                continue;
            }
            int diff = -1;
            for (int i = 0; i < reread.Length; i++) if (written[i] != reread[i]) { diff = i; break; }
            if (diff >= 0) mismatches.Add($"{t.Name}: pixel data differs at byte {diff} after reload");
            else if (reread.Length < written.Length)
                notes.Add($"{t.Name}: {written.Length - reread.Length} bytes of the smallest mip levels are written but not re-read by CodeWalker (tight mip-tail sizing)");
        }
        foreach (var r in backTextures.Where(r => !builtTextures.Any(t => t.Name == r.Name))) mismatches.Add($"{r.Name}: unexpected texture after reload");

        Program.AtomicWrite(outPath, bytes);
        return new
        {
            ok = true,
            output = outPath,
            bytes = bytes.Length,
            gen = gen9 ? "gen9" : "legacy",
            resourceVersion = BitConverter.ToInt32(bytes, 4),
            textures = Describe(backTextures, null),
            roundTrip = new { ok = mismatches.Count == 0, mismatches, notes },
        };
    }

    public static object RpfList(string input)
    {
        var rpfPath = Program.ExistingFile(input);
        var size = new FileInfo(rpfPath).Length;
        if (size > MaxRpfBytes) throw new BridgeException("too_large", "The archive is larger than 1 GiB.");
        var errors = new List<string>();
        var rpf = new RpfFile(rpfPath, Path.GetFileName(rpfPath));
        rpf.ScanStructure(_ => { }, e => errors.Add(e.Replace('\n', ' ')));
        if (rpf.AllEntries == null)
            throw new BridgeException("parse_failed", "CodeWalker could not read the archive: " + (errors.FirstOrDefault() ?? rpf.LastError ?? "unknown error"));

        var entries = new List<object>();
        var ytds = new List<object>();
        var ydrs = new List<object>();
        string Rel(RpfEntry e)
        {
            // CodeWalker paths are "<archive name>\\a\\b"; report them relative to the archive, '/'-separated.
            var p = e.Path ?? "";
            var prefix = rpf.Path + "\\";
            if (p.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) p = p[prefix.Length..];
            else if (string.Equals(p, rpf.Path, StringComparison.OrdinalIgnoreCase)) p = "";
            return p.Replace('\\', '/');
        }
        foreach (var e in rpf.AllEntries)
        {
            switch (e)
            {
                case RpfDirectoryEntry d:
                    entries.Add(new { path = Rel(d), kind = "directory", count = d.EntriesCount });
                    break;
                case RpfResourceFileEntry r:
                {
                    entries.Add(new { path = Rel(r), kind = "resource", size = r.FileSize, version = r.Version, systemFlags = r.SystemFlags.Value, graphicsFlags = r.GraphicsFlags.Value });
                    if (r.NameLower.EndsWith(".ydr", StringComparison.Ordinal))
                    {
                        // models (weapon packs): loaded the way the game's streaming would hand them to CodeWalker
                        try
                        {
                            var data = rpf.ExtractFile(r) ?? throw new Exception(rpf.LastError ?? "extract failed");
                            RpfManager.IsGen9 = r.Version == 159 || r.Version == 154;
                            var ydr = new YdrFile();
                            ydr.Load(data, r);
                            var d = ydr.Drawable;
                            if (d == null) throw new Exception("CodeWalker could not read the drawable");
                            ydrs.Add(new
                            {
                                path = Rel(r),
                                ok = d.DrawableModels != null,
                                bones = (d.Skeleton?.Bones?.Items ?? Array.Empty<Bone>()).Select(b => b.Name).ToArray(),
                                embeddedTextures = (d.ShaderGroup?.TextureDictionary?.Textures?.data_items ?? Array.Empty<Texture>()).Select(t => t.Name).ToArray(),
                            });
                        }
                        catch (Exception ex)
                        {
                            ydrs.Add(new { path = Rel(r), ok = false, error = ex.Message.Replace('\n', ' '), bones = Array.Empty<string>(), embeddedTextures = Array.Empty<string>() });
                        }
                    }
                    if (r.NameLower.EndsWith(".ytd", StringComparison.Ordinal))
                    {
                        try
                        {
                            var data = rpf.ExtractFile(r) ?? throw new Exception(rpf.LastError ?? "extract failed");
                            RpfManager.IsGen9 = r.Version == 5;
                            var ytd = new YtdFile();
                            ytd.Load(data, r);
                            var tex = ytd.TextureDict?.Textures?.data_items ?? Array.Empty<Texture>();
                            ytds.Add(new { path = Rel(r), ok = tex.Length > 0, textures = Describe(tex, null) });
                        }
                        catch (Exception ex)
                        {
                            ytds.Add(new { path = Rel(r), ok = false, error = ex.Message.Replace('\n', ' '), textures = Array.Empty<object>() });
                        }
                    }
                    break;
                }
                case RpfBinaryFileEntry b:
                {
                    var data = rpf.ExtractFile(b);
                    entries.Add(new
                    {
                        path = Rel(b),
                        kind = "binary",
                        size = b.FileUncompressedSize,
                        compressed = b.FileSize > 0,
                        extracted = data != null,
                        sha256 = data == null ? null : Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant(),
                    });
                    break;
                }
            }
        }
        return new { ok = errors.Count == 0, encryption = rpf.Encryption.ToString(), entryCount = rpf.AllEntries.Count, entries, ytds, ydrs, errors };
    }

    // ------------------------------------------------------------------ helpers

    private static byte[] ReadCapped(string path, long max)
    {
        if (new FileInfo(path).Length > max) throw new BridgeException("too_large", $"The file is larger than {max / (1024 * 1024)} MiB.");
        return File.ReadAllBytes(path);
    }

    private static (int version, bool gen9) ResourceVersion(byte[] data, string code, string what)
    {
        if (data.Length < 16 || BitConverter.ToUInt32(data, 0) != 0x37435352)
            throw new BridgeException(code, $"The file does not start with an RSC7 resource header; it is not {what}.");
        var version = BitConverter.ToInt32(data, 4);
        return (version, version == 5);
    }

    private static object[] Describe(IEnumerable<Texture> textures, string? ddsFolder) =>
        textures.Select(t => (object)new
        {
            name = t.Name,
            width = (int)t.Width,
            height = (int)t.Height,
            mipLevels = (int)t.Levels,
            format = t.Format.ToString(),
            usage = t.Usage.ToString(),
            dataBytes = t.Data?.FullData?.Length ?? 0,
            dds = ddsFolder == null ? null : Path.Combine(ddsFolder, t.Name + ".dds"),
        }).ToArray();
}
