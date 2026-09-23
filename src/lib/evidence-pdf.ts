import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_PDF_BYTES = 12 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 300;
const MAX_PDF_NESTING = 64;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface PdfPage {
  pageNumber: number;
  text: string;
  paragraphs: string[];
}

export interface PdfEvidenceText {
  pages: PdfPage[];
}

export interface PdfProcessRequest {
  command: string;
  args: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

export interface PdfProcessResult {
  code: number | null;
  stdout: Uint8Array;
  stderr: string;
  timedOut?: boolean;
}

export interface PdfExtractorDependencies {
  command?: string;
  timeoutMs?: number;
  tempRoot?: string;
  runProcess?: (request: PdfProcessRequest) => Promise<PdfProcessResult>;
}

export class PdfEvidenceError extends Error {
  readonly code = "unsupported" as const;
}

function pdfMagic(bytes: Uint8Array): boolean {
  const prefix = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  return prefix.includes("%PDF-");
}

function assertPdfEnvelope(bytes: Uint8Array): void {
  if (!bytes.length || bytes.length > MAX_PDF_BYTES) throw new PdfEvidenceError("PDF 원문 크기 상한 초과");
  if (!pdfMagic(bytes)) throw new PdfEvidenceError("PDF 식별자가 없는 문서");
  const source = new TextDecoder("latin1").decode(bytes);
  if (/\/Encrypt(?:\s+\d+\s+\d+\s+R|\s*<<)/.test(source)) throw new PdfEvidenceError("암호화된 PDF는 지원하지 않습니다.");

  // 외부 파서에 넘기기 전 사전 경계다. 문자열·스트림 내용은 구조 깊이로 세지 않는다.
  let depth = 0;
  let literalDepth = 0;
  let comment = false;
  let stream = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (stream) {
      const end = source.indexOf("endstream", index);
      if (end < 0) throw new PdfEvidenceError("손상된 PDF 스트림");
      index = end + "endstream".length - 1;
      stream = false;
      continue;
    }
    if (comment) {
      if (char === "\n" || char === "\r") comment = false;
      continue;
    }
    if (literalDepth) {
      if (char === "\\") index++;
      else if (char === "(") literalDepth++;
      else if (char === ")") literalDepth--;
      if (literalDepth > MAX_PDF_NESTING) throw new PdfEvidenceError("PDF 문자열 중첩 안전 경계 초과");
      continue;
    }
    if (char === "%") { comment = true; continue; }
    if (char === "(") { literalDepth = 1; continue; }
    if (source.startsWith("stream", index) && /[\s>\]]/.test(source[index - 1] ?? " ") && /[\s\r\n]/.test(source[index + 6] ?? "")) {
      stream = true;
      index += 5;
      continue;
    }
    if (source.startsWith("<<", index) || char === "[") { depth++; if (char === "<") index++; }
    else if (source.startsWith(">>", index) || char === "]") { depth--; if (char === ">") index++; }
    if (depth < 0 || depth > MAX_PDF_NESTING) throw new PdfEvidenceError("PDF 구조 중첩 안전 경계 초과");
  }
  if (literalDepth || depth) throw new PdfEvidenceError("손상된 PDF 구조");
}

async function defaultRunProcess(request: PdfProcessRequest): Promise<PdfProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(request.command, request.args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;
    const finish = (error?: unknown, code: number | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8"), timedOut });
    };
    const abort = () => { child.kill("SIGKILL"); finish(request.signal?.reason ?? new Error("PDF 추출 취소")); };
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, request.timeoutMs);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) return abort();
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > request.maxOutputBytes) { outputExceeded = true; child.kill("SIGKILL"); return; }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const kept = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (outputExceeded) return finish(new PdfEvidenceError("PDF 추출 결과 크기 상한 초과"));
      finish(undefined, code);
    });
  });
}

function normalizePage(text: string): { text: string; paragraphs: string[] } {
  const cleaned = text.replace(/\r\n?/g, "\n").replace(/[\t\u00a0]+/g, " ").trim();
  const paragraphs = cleaned.split(/\n\s*\n+/).map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean);
  return { text: paragraphs.join("\n\n"), paragraphs };
}

export async function extractPdfEvidence(bytes: Uint8Array, dependencies: PdfExtractorDependencies = {}, signal?: AbortSignal): Promise<PdfEvidenceText> {
  assertPdfEnvelope(bytes);
  signal?.throwIfAborted();
  const command = dependencies.command ?? "pdftotext";
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runProcess = dependencies.runProcess ?? defaultRunProcess;
  let directory: string | undefined;
  try {
    const available = await runProcess({ command, args: ["-v"], timeoutMs: Math.min(timeoutMs, 2_000), maxOutputBytes: MAX_STDERR_BYTES, signal });
    if (available.code !== 0 || available.timedOut) throw new PdfEvidenceError("pdftotext를 사용할 수 없습니다.");
    directory = await fs.mkdtemp(path.join(dependencies.tempRoot ?? os.tmpdir(), "evidence-pdf-"));
    await fs.chmod(directory, 0o700);
    const input = path.join(directory, `${randomBytes(12).toString("hex")}.pdf`);
    await fs.writeFile(input, bytes, { mode: 0o600, flag: "wx" });
    const result = await runProcess({
      command,
      args: ["-layout", "-enc", "UTF-8", "-f", "1", "-l", String(MAX_PAGES + 1), input, "-"],
      timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      signal,
    });
    if (result.timedOut) throw new PdfEvidenceError("PDF 텍스트 추출 시간 초과");
    if (result.stdout.byteLength > MAX_OUTPUT_BYTES) throw new PdfEvidenceError("PDF 추출 결과 크기 상한 초과");
    if (result.code !== 0 || /(?:password|encrypted|damaged|syntax error|may not be a pdf)/i.test(result.stderr)) {
      throw new PdfEvidenceError("암호화되었거나 손상된 PDF는 지원하지 않습니다.");
    }
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout); }
    catch { throw new PdfEvidenceError("PDF 추출 결과의 문자 인코딩이 손상되었습니다."); }
    const rawPages = text.replace(/\f(?:\s*\f)*\s*$/, "").split("\f");
    if (rawPages.length > MAX_PAGES) throw new PdfEvidenceError("PDF 페이지 수 상한 초과");
    const pages = rawPages.map((page, index) => ({ pageNumber: index + 1, ...normalizePage(page) }));
    if (!pages.some((page) => page.text.length >= 35)) throw new PdfEvidenceError("텍스트가 없거나 이미지로만 구성된 PDF");
    return { pages };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof PdfEvidenceError) throw error;
    throw new PdfEvidenceError("pdftotext를 사용할 수 없거나 PDF 추출에 실패했습니다.");
  } finally {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
}

export const PDF_EVIDENCE_LIMITS = {
  maxCompressedBytes: MAX_PDF_BYTES,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  maxPages: MAX_PAGES,
  maxNesting: MAX_PDF_NESTING,
} as const;

export function hasPdfMagic(bytes: Uint8Array): boolean {
  return pdfMagic(bytes);
}
