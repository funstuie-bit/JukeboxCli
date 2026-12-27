import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { PresetImport } from "./PresetImport";
import { listImportedPacks, type ImportedPack } from "../../player/import-preset-pack";
import { SelectField } from "./FormHelpers";
import { downloadedPackInstalled, installPresetPack, DOWNLOADABLE_PACKS, type DownloadablePack, PRESET_PACKS, presetPackLabel, type PresetPack } from "../../player/linux-preset-packs";

export function PresetPacks({ selected, focused, onSelect, onBack, onTextMode = () => {} }: {
  selected: PresetPack; focused: boolean; onSelect: (pack: PresetPack) => void; onBack: () => void; onTextMode?: (text: boolean) => void;
}) {
  const [installed, setInstalled] = useState(new Set<DownloadablePack>());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<DownloadablePack | null>(null);
  const [imports, setImports] = useState<ImportedPack[]>([]);
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState("");
  const guard = useRef(false);
  useEffect(() => {
    let active = true;
    void listImportedPacks().then(packs => { if (active) setImports(packs); });
    void Promise.all(DOWNLOADABLE_PACKS.map(async p => await downloadedPackInstalled(p) ? p : null))
      .then(packs => {
        if (!active) return;
        setInstalled(new Set(packs.filter(p => p !== null)));
        setLoading(false);
      });
    return () => { active = false; };
  }, []);
  const download = async () => {
    if (!confirm) return;
    const pack = confirm;
    if (guard.current) return;
    guard.current = true; setBusy(true);
    try {
      await installPresetPack(pack, setStatus);
      setInstalled(previous => new Set(previous).add(pack));
      onSelect(pack);
      setStatus(`${presetPackLabel(pack)} installed and selected. Close fullscreen, then press F again.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
    finally { guard.current = false; setBusy(false); setConfirm(null); }
  };
  if (importing) return <PresetImport focused={focused} onTextMode={onTextMode} onBack={() => setImporting(false)} onInstalled={pack => { setImports(p => [...p, pack]); onSelect(pack.id); setImporting(false); }} />;
  return <Box flexDirection="column">
    <Text>Active: {imports.find(p => p.id === selected)?.name ?? presetPackLabel(selected)}</Text>
    <Text>Classic is included with projectM. Extra packs download only when chosen.</Text>
    <Text>Some presets need newer renderers; press Ctrl+R in projectM to skip one.</Text>
    {status ? <Text>{status}</Text> : null}
    {busy || loading ? <Text>{busy ? "Installing… Keep JukeboxCli open." : "Checking installed packs…"}</Text> :
      confirm ? <SelectField key="confirm" focused={focused} title={`Download ${presetPackLabel(confirm)} and textures (${confirm === "cream-of-the-crop" ? "~14 MB download, ~140 MB disk" : confirm === "en-d" ? "~6 MB download" : "~4 MB download"})?`}
        options={[{ label: "Back", value: "back" }, { label: "Download and select", value: "download" }]}
        onSelect={value => { if (value === "download") void download(); else setConfirm(null); }} onCancel={() => setConfirm(null)} /> :
        <SelectField key={`packs-${installed.size}-${selected}`} focused={focused} title="MilkDrop packs"
          options={[
            ...PRESET_PACKS.filter(p => p === "classic" || installed.has(p === "combined" ? "cream-of-the-crop" : p)).map(p => ({ label: `${presetPackLabel(p)}${p === selected ? " · selected" : ""}`, value: p })),
            ...DOWNLOADABLE_PACKS.filter(p => !installed.has(p)).map(p => ({ label: `Download ${presetPackLabel(p)}…`, value: `download:${p}` })),
            ...imports.map(p => ({ label: `${p.name}${p.id === selected ? " · selected" : ""}`, value: p.id })),
            { label: "Import ZIP or folder…", value: "import" },
            { label: "Back", value: "back" },
          ]} onSelect={value => {
            if (value.startsWith("download:")) setConfirm(value.slice(9) as DownloadablePack);
            else if (value === "import") setImporting(true);
            else if (value === "back") onBack();
            else { onSelect(value as PresetPack); setStatus("Selected. Close any open fullscreen window, then press F again."); }
          }} onCancel={onBack} />}
  </Box>;
}
