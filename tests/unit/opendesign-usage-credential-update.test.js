/**
 * OpenDesign Go usage-credential updates.
 *
 * The quota credential (registry `usageCredential`) is write-only: the API
 * strips `opendesignControlKey` from every connection response, so the browser
 * can never see whether the connection already stores one. A dashboard user
 * who signed in through the provider page and now wants to pin a workspace
 * therefore has to save a credential update that carries only the workspace id.
 *
 * These tests pin the server half of that flow: the stored control key must
 * survive the update, an update that would leave the required control key
 * missing must be refused, and an unrelated edit must never be blocked by a
 * credential the connection never had.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const CONTROL_KEY = "vela_ctrl_stored_key";
const WORKSPACE_ID = "c9cvnjeqq8watiii2r7p3k6g";

let tempDir;
let createConnection;
let updateConnection;
let getStoredConnection;

function request(method, url, body) {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function createOpenDesignConnection(providerSpecificData) {
  const response = await createConnection(request("POST", "https://9router.local/api/providers", {
    provider: "opendesign-go",
    name: "opendesign test connection",
    apiKey: "sk-amr-runtime-key",
    providerSpecificData,
  }));
  expect(response.status).toBe(201);
  const body = await response.json();
  return body.connection.id;
}

describe("OpenDesign usage credential update", () => {
  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-opendesign-usage-credential-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
    vi.doMock("next/server", () => ({
      NextResponse: {
        json(body, init = {}) {
          return new Response(JSON.stringify(body), {
            status: init.status || 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    }));

    ({ POST: createConnection } = await import("@/app/api/providers/route.js"));
    ({ PUT: updateConnection } = await import("@/app/api/providers/[id]/route.js"));
    ({ getProviderConnectionById: getStoredConnection } = await import("@/models/index.js"));
  });

  afterEach(() => {
    vi.doUnmock("next/server");
    vi.resetModules();
    global._dbAdapter?.instance?.close?.();
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("keeps the stored control key when only the workspace id is saved", async () => {
    const id = await createOpenDesignConnection({ opendesignControlKey: CONTROL_KEY });

    const response = await updateConnection(
      request("PUT", `https://9router.local/api/providers/${id}`, {
        providerSpecificData: { opendesignWorkspaceId: WORKSPACE_ID },
      }),
      { params: Promise.resolve({ id }) },
    );

    expect(response.status).toBe(200);
    const stored = await getStoredConnection(id);
    expect(stored.providerSpecificData.opendesignControlKey).toBe(CONTROL_KEY);
    expect(stored.providerSpecificData.opendesignWorkspaceId).toBe(WORKSPACE_ID);
  });

  it("keeps the stored control key when the browser sends the field blank", async () => {
    const id = await createOpenDesignConnection({ opendesignControlKey: CONTROL_KEY });

    const response = await updateConnection(
      request("PUT", `https://9router.local/api/providers/${id}`, {
        providerSpecificData: { opendesignControlKey: "", opendesignWorkspaceId: WORKSPACE_ID },
      }),
      { params: Promise.resolve({ id }) },
    );

    expect(response.status).toBe(200);
    const stored = await getStoredConnection(id);
    expect(stored.providerSpecificData.opendesignControlKey).toBe(CONTROL_KEY);
    expect(stored.providerSpecificData.opendesignWorkspaceId).toBe(WORKSPACE_ID);
  });

  it("refuses an update that would leave the required control key missing", async () => {
    const id = await createOpenDesignConnection({});

    const response = await updateConnection(
      request("PUT", `https://9router.local/api/providers/${id}`, {
        providerSpecificData: { opendesignWorkspaceId: WORKSPACE_ID },
      }),
      { params: Promise.resolve({ id }) },
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Control Key is required.");
    const stored = await getStoredConnection(id);
    expect(stored.providerSpecificData?.opendesignWorkspaceId).toBeUndefined();
  });

  it("does not reject an unrelated edit of a connection without a control key", async () => {
    const id = await createOpenDesignConnection({});

    const response = await updateConnection(
      request("PUT", `https://9router.local/api/providers/${id}`, { name: "Renamed connection" }),
      { params: Promise.resolve({ id }) },
    );

    expect(response.status).toBe(200);
    const stored = await getStoredConnection(id);
    expect(stored.name).toBe("Renamed connection");
  });
});
