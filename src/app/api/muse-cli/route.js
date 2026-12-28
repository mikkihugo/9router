import { NextResponse } from "next/server";
import {
  getMuseCliStatus,
  getMuseCliLogTail,
  installMuseCli,
  startMuseCliLogin,
  logoutMuseCli,
  cancelMuseCliAction,
  uninstallMuseCli,
} from "@/lib/museCli/manage";

export const dynamic = "force-dynamic";

const ACTIONS = {
  install: () => installMuseCli(),
  login: () => startMuseCliLogin(),
  logout: () => logoutMuseCli(),
  cancel: () => cancelMuseCliAction(),
};

function errorStatus(error) {
  if (error.code === "BUSY") return 409;
  if (error.code === "NOT_INSTALLED") return 400;
  return 500;
}

export async function GET(req) {
  try {
    if (new URL(req.url).searchParams.get("log") === "1") {
      return NextResponse.json({ log: getMuseCliLogTail() });
    }
    return NextResponse.json(getMuseCliStatus());
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req) {
  const body = await req.json().catch(() => ({}));
  const run = ACTIONS[body?.action];
  if (!run) {
    return NextResponse.json({ error: `Unknown action: ${body?.action}` }, { status: 400 });
  }
  try {
    const result = await run();
    return NextResponse.json({ ...result, status: getMuseCliStatus() });
  } catch (error) {
    return NextResponse.json({ error: error.message, code: error.code || null }, { status: errorStatus(error) });
  }
}

export async function DELETE() {
  try {
    const result = uninstallMuseCli();
    return NextResponse.json({ ...result, status: getMuseCliStatus() });
  } catch (error) {
    return NextResponse.json({ error: error.message, code: error.code || null }, { status: errorStatus(error) });
  }
}
