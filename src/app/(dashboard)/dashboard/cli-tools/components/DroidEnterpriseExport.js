import { useEffect, useId, useMemo, useState } from "react";
import { Button, Modal } from "@/shared/components";
import {
  buildDroidEnterpriseConfig,
  DROID_ENTERPRISE_KEY_ENV,
  DROID_ENTERPRISE_PROTOCOLS,
  listDroidEnterpriseCombos,
} from "./factoryEnterpriseConfig";

const fieldClass = "w-full rounded border border-border bg-bg-secondary px-2 py-1.5 text-sm";

export default function DroidEnterpriseExport({ baseUrl, onClose }) {
  const fieldId = useId();
  const [gatewayUrl, setGatewayUrl] = useState(baseUrl.startsWith("https://") ? baseUrl : "");
  const [combos, setCombos] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [selections, setSelections] = useState(new Map());
  const [currentJson, setCurrentJson] = useState("");
  const [copyResult, setCopyResult] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    async function loadCombos() {
      try {
        const res = await fetch("/api/combos", { signal: controller.signal });
        if (!res.ok) throw new Error("Could not load combos.");
        const data = await res.json();
        if (!controller.signal.aborted) setCombos(listDroidEnterpriseCombos(data.combos));
      } catch {
        if (!controller.signal.aborted) setLoadError(true);
      }
    }
    loadCombos();
    return () => controller.abort();
  }, []);

  const { draft, output, error } = useMemo(() => {
    if (!selections.size) return {};
    try {
      const currentDraft = buildDroidEnterpriseConfig({
        gatewayUrl,
        selections: [...selections].map(([name, provider]) => ({ name, provider })),
        currentJson,
      });
      return { draft: currentDraft, output: JSON.stringify(currentDraft.settings, null, 2) };
    } catch (error) {
      return { error: error.message };
    }
  }, [gatewayUrl, selections, currentJson]);

  function setCombo(name, provider) {
    setCopyResult(null);
    setSelections((previous) => {
      const next = new Map(previous);
      if (provider === null) next.delete(name);
      else next.set(name, provider);
      return next;
    });
  }

  async function copyDraft() {
    if (!output) return;
    try {
      await navigator.clipboard.writeText(output);
      setCopyResult({ output, message: "Enterprise config copied." });
    } catch {
      setCopyResult({ output, message: "Clipboard unavailable. Select and copy the preview manually." });
    }
  }

  return (
    <Modal isOpen onClose={onClose} title="Factory Droid Enterprise Config" size="xl">
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-text-muted">
          Prepare org custom models in this browser without changing any settings. Configure{" "}
          <code>{DROID_ENTERPRISE_KEY_ENV}</code> on each Droid execution host.
        </p>
        <label className="flex flex-col gap-1">
          Gateway URL
          <input
            type="url"
            className={fieldClass}
            placeholder="https://gateway.example.com"
            value={gatewayUrl}
            onChange={(e) => { setGatewayUrl(e.target.value); setCopyResult(null); }}
          />
          <span className="text-xs text-text-muted">Use the HTTPS base URL reachable from those hosts.</span>
        </label>

        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1">Chat combos</legend>
          {loadError && <p role="alert">Could not load chat combos. Close and reopen to retry.</p>}
          {!loadError && !combos && <p role="status">Loading chat combos…</p>}
          {combos?.length === 0 && <p className="text-text-muted">Create a nonempty chat combo first.</p>}
          {combos?.length > 0 && (
            <div className="max-h-44 overflow-y-auto rounded border border-border p-2">
              {combos.map((name) => (
                <div key={name} className="flex min-w-0 flex-wrap items-center gap-2 py-1">
                  <label className="flex min-w-0 flex-1 items-center gap-2 break-all">
                    <input type="checkbox" checked={selections.has(name)} onChange={(e) => setCombo(name, e.target.checked ? "" : null)} />
                    {name}
                  </label>
                  {selections.has(name) && (
                    <select
                      aria-label={`Protocol for ${name}`}
                      className="rounded border border-border bg-bg-secondary px-2 py-1"
                      value={selections.get(name)}
                      onChange={(e) => setCombo(name, e.target.value)}
                    >
                      <option value="">Keep existing or choose for new</option>
                      {DROID_ENTERPRISE_PROTOCOLS.map(({ provider, label }) => (
                        <option key={provider} value={provider}>{label}</option>
                      ))}
                    </select>
                  )}
                </div>
              ))}
            </div>
          )}
        </fieldset>

        <label htmlFor={`${fieldId}-current`}>
          Current Raw Configuration (optional)
        </label>
        <textarea
          id={`${fieldId}-current`}
          className={`${fieldClass} -mt-3 font-mono`}
          rows={4}
          autoComplete="off"
          spellCheck={false}
          value={currentJson}
          onChange={(e) => { setCurrentJson(e.target.value); setCopyResult(null); }}
          placeholder="Paste the latest org settings JSON. Do not paste secrets."
        />
        <p className="text-xs text-text-muted">
          A merge only adds new models. If your org config uses inline credential helpers, copy a snippet instead and merge it in Factory.
        </p>
        {error && <p role="alert" className="text-red-500">{error}</p>}

        {draft && (
          <div className="flex flex-col gap-2">
            <p className="text-text-muted">
              {draft.merged
                ? `Merged draft: ${draft.addedIds.length} added, ${draft.keptIds.length} selected models already present. Review in Factory before saving.`
                : "Snippet only. Add these entries to customModels; do not replace the entire org configuration."}
            </p>
            <textarea
              aria-label="Enterprise config preview"
              className={`${fieldClass} font-mono`}
              rows={8}
              spellCheck={false}
              readOnly
              value={output}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" onClick={copyDraft} disabled={!output}>Copy Enterprise Config</Button>
          <a href="https://app.factory.ai/" target="_blank" rel="noopener noreferrer" className="text-primary underline">
            Open Factory
          </a>
        </div>
        {copyResult && copyResult.output === output && <p role="status">{copyResult.message}</p>}
        <p className="text-xs text-text-muted">
          In Factory, select the correct org, then open Enterprise Controls → Raw Configuration to review and save.
        </p>
      </div>
    </Modal>
  );
}
