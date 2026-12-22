"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Badge, Button } from "@/shared/components";

const POLL_MS = 1500;

async function fetchSnapshot() {
  const [status, logRes] = await Promise.all([
    fetch("/api/muse-cli", { cache: "no-store" }).then((r) => r.json()),
    fetch("/api/muse-cli?log=1", { cache: "no-store" }).then((r) => r.json()),
  ]);
  return { status, log: logRes.log || "" };
}

export default function MuseCliCard() {
  const [status, setStatus] = useState(null);
  const [log, setLog] = useState("");
  const [error, setError] = useState("");
  const pollRef = useRef(null);

  const refresh = useCallback(async () => {
    const snapshot = await fetchSnapshot();
    setStatus(snapshot.status);
    setLog(snapshot.log);
    return snapshot.status;
  }, []);

  const stopPolling = useCallback(() => {
    clearInterval(pollRef.current);
    pollRef.current = null;
  }, []);

  const startPolling = useCallback(() => {
    if (pollRef.current) return;
    pollRef.current = setInterval(async () => {
      const s = await refresh().catch(() => null);
      if (s && !s.running) stopPolling();
    }, POLL_MS);
  }, [refresh, stopPolling]);

  useEffect(() => {
    let cancelled = false;
    fetchSnapshot()
      .then((snapshot) => {
        if (cancelled) return;
        setStatus(snapshot.status);
        setLog(snapshot.log);
        if (snapshot.status.running) startPolling();
      })
      .catch((e) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [startPolling, stopPolling]);

  const run = async (method, action) => {
    setError("");
    startPolling();
    const res = await fetch("/api/muse-cli", {
      method,
      headers: { "Content-Type": "application/json" },
      body: action ? JSON.stringify({ action }) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) setError(data.error || `Request failed (${res.status})`);
    await refresh().catch(() => null);
  };

  if (!status) return null;
  const busy = Boolean(status.running);

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">Muse Code CLI (local SDK transport)</h3>
          <Badge variant={status.installed ? "success" : "default"}>
            {status.installed ? status.version : "not installed"}
          </Badge>
          <Badge variant={status.signedIn ? "success" : "warning"}>{status.signedIn ? "signed in" : "signed out"}</Badge>
          {status.sdkVersion && <Badge variant="default">SDK {status.sdkVersion}</Badge>}
          {busy && <Badge variant="info">{status.running}…</Badge>}
        </div>

        <div className="flex flex-wrap gap-2">
          {!status.installed && (
            <Button size="sm" disabled={busy} onClick={() => run("POST", "install")}>Install CLI</Button>
          )}
          {status.installed && !status.signedIn && (
            <Button size="sm" disabled={busy} onClick={() => run("POST", "login")}>Sign in</Button>
          )}
          {status.installed && status.signedIn && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => run("POST", "logout")}>Sign out</Button>
          )}
          {status.installed && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => run("DELETE")}>Uninstall CLI</Button>
          )}
          {busy && (
            <Button size="sm" variant="ghost" onClick={() => run("POST", "cancel")}>Cancel</Button>
          )}
        </div>

        {status.login && (
          <div className="rounded-lg border border-primary/40 p-3 text-sm">
            <p>
              Open{" "}
              <a className="text-primary underline" href={status.login.url} target="_blank" rel="noopener noreferrer">
                {status.login.url}
              </a>{" "}
              and confirm the code <code className="font-mono font-semibold">{status.login.code}</code>.
            </p>
          </div>
        )}

        {error && <p className="text-xs text-red-500">{error}</p>}
        {log && (
          <pre className="max-h-48 overflow-auto rounded bg-black/5 p-2 text-xs dark:bg-white/5">{log}</pre>
        )}
      </div>
    </Card>
  );
}
