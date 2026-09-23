import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  extractPdfEvidence, hasPdfMagic, PdfEvidenceError, PDF_EVIDENCE_LIMITS,
  type PdfProcessRequest, type PdfProcessResult,
} from "../src/lib/evidence-pdf";

// xref 위치까지 계산하는 작은 단일 페이지 PDF다. 바이너리 픽스처를 저장소에 넣지 않는다.
export function tinyPdf(text = "Official PDF evidence page with enough source text"): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const result = (stdout = "", patch: Partial<PdfProcessResult> = {}): PdfProcessResult => ({
  code: 0,
  stdout: Buffer.from(stdout),
  stderr: "",
  ...patch,
});

export async function runPdfEvidenceTests(): Promise<void> {
  const bytes = tinyPdf();
  assert.equal(hasPdfMagic(bytes), true);
  assert.equal(hasPdfMagic(Buffer.from("not a pdf")), false);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pdf-evidence-test-"));
  const calls: PdfProcessRequest[] = [];
  let inputPath = "";
  const runProcess = async (request: PdfProcessRequest): Promise<PdfProcessResult> => {
    calls.push(request);
    if (request.args[0] === "-v") return result();
    inputPath = request.args.at(-2)!;
    assert.equal((await fs.stat(inputPath)).mode & 0o777, 0o600, "PDF 임시 파일은 소유자만 읽고 써야 한다");
    assert.deepEqual(await fs.readFile(inputPath), Buffer.from(bytes));
    return result("공식 PDF 안내\n\n청약통장 소득 요건은 과세 자료로 확인한다.\f두 번째 페이지의 예외 조건이다.\f");
  };
  try {
    const extracted = await extractPdfEvidence(bytes, { command: "fake-pdftotext", tempRoot: root, runProcess });
    assert.equal(extracted.pages.length, 2);
    assert.equal(extracted.pages[0].pageNumber, 1);
    assert.equal(extracted.pages[1].pageNumber, 2);
    assert.equal(extracted.pages[0].paragraphs[1], "청약통장 소득 요건은 과세 자료로 확인한다.");
    assert.deepEqual(calls.map((call) => call.args[0]), ["-v", "-layout"]);
    assert.equal(calls[1].args.at(-1), "-", "추출 결과는 제한할 수 있는 stdout으로 받아야 한다");
    assert.equal(calls.every((call) => call.command === "fake-pdftotext"), true);
    await assert.rejects(fs.stat(inputPath));
    assert.deepEqual(await fs.readdir(root), [], "성공 뒤 임시 디렉터리를 남기지 않는다");

    const unavailable = () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
    await assert.rejects(extractPdfEvidence(bytes, { tempRoot: root, runProcess: unavailable }), PdfEvidenceError);
    assert.deepEqual(await fs.readdir(root), [], "도구 확인 실패 때 임시 파일을 만들지 않는다");

    const timeout = async (request: PdfProcessRequest) => request.args[0] === "-v" ? result() : result("", { timedOut: true, code: null });
    await assert.rejects(extractPdfEvidence(bytes, { tempRoot: root, runProcess: timeout }), /시간 초과/);
    assert.deepEqual(await fs.readdir(root), [], "시간 초과 뒤 임시 디렉터리를 남기지 않는다");

    const corrupt = async (request: PdfProcessRequest) => request.args[0] === "-v" ? result() : result("", { code: 1, stderr: "Syntax Error" });
    await assert.rejects(extractPdfEvidence(bytes, { tempRoot: root, runProcess: corrupt }), /손상된 PDF/);
    const imageOnly = async (request: PdfProcessRequest) => request.args[0] === "-v" ? result() : result("\f");
    await assert.rejects(extractPdfEvidence(bytes, { tempRoot: root, runProcess: imageOnly }), /이미지로만/);
    const tooManyPages = async (request: PdfProcessRequest) => request.args[0] === "-v" ? result() :
      result(Array.from({ length: PDF_EVIDENCE_LIMITS.maxPages + 1 }, () => "페이지의 충분한 원문 텍스트가 여기에 들어 있다.").join("\f"));
    await assert.rejects(extractPdfEvidence(bytes, { tempRoot: root, runProcess: tooManyPages }), /페이지 수 상한/);
    const tooMuchOutput = async (request: PdfProcessRequest) => request.args[0] === "-v" ? result() :
      result("x".repeat(PDF_EVIDENCE_LIMITS.maxOutputBytes + 1));
    await assert.rejects(extractPdfEvidence(bytes, { tempRoot: root, runProcess: tooMuchOutput }), /결과 크기 상한/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }

  await assert.rejects(extractPdfEvidence(Buffer.from("%PDF-1.4\n<<"), { runProcess: async () => result() }), /손상된 PDF 구조/);
  await assert.rejects(extractPdfEvidence(Buffer.from(`%PDF-1.4\n${"<<".repeat(PDF_EVIDENCE_LIMITS.maxNesting + 1)}${">>".repeat(PDF_EVIDENCE_LIMITS.maxNesting + 1)}`),
    { runProcess: async () => result() }), /중첩 안전 경계/);
  await assert.rejects(extractPdfEvidence(Buffer.from("%PDF-1.4\n<< /Encrypt 1 0 R >>"), { runProcess: async () => result() }), /암호화/);
  await assert.rejects(extractPdfEvidence(Buffer.alloc(PDF_EVIDENCE_LIMITS.maxCompressedBytes + 1, 0x20),
    { runProcess: async () => result() }), /크기 상한/);
}
