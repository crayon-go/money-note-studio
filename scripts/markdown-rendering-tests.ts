import assert from "node:assert/strict";
import {
  countBodyChars,
  imageSlotsForBody,
  mdToHtml,
  normalizeGeneratedMarkdown,
  splitBodyForImages,
  splitIntoParagraphUnits,
} from "../src/lib/markdown";

export function runMarkdownRenderingTests(): void {
  const spacer = '<p style="margin:0;line-height:1.6;">&nbsp;</p>';
  const paragraphStyle = "margin:0 0 16px;line-height:1.9;color:#1f2937;";
  const plain = mdToHtml("첫 문장이다. 다음 문장이다.\n이어지는 문장이다.\n\n다른 문단이다.");
  assert.equal(plain, `<p style="${paragraphStyle}">첫 문장이다. 다음 문장이다. 이어지는 문장이다.</p>\n${spacer}\n<p style="${paragraphStyle}">다른 문단이다.</p>\n${spacer}`);
  assert.doesNotMatch(plain, /<br|text-align:center/);

  // 원문 HTML·이미지 문법은 어떤 블록에서도 실행·외부 임베드가 되지 않는다.
  const hostile = '<script>alert("x")</script><img src="https://example.test/pixel" onerror="alert(1)"><svg onload=alert(1)>';
  for (const body of [
    hostile,
    `## ${hostile}`,
    `> ${hostile}`,
    `- ${hostile}\n- 다음`,
    `1. ${hostile}\n2. 다음`,
    `- [x] ${hostile}`,
    `:::quote\n${hostile}\n:::`,
    `:::warn\n${hostile}\n:::`,
    `| 항목 |\n| --- |\n| ${hostile} |`,
    `\x60\x60\x60html\n${hostile}\n\x60\x60\x60`,
    `![이미지](https://example.test/pixel)\n${hostile}`,
  ]) {
    const html = mdToHtml(body);
    assert.doesNotMatch(html, /<(?:script|img|svg|iframe|object|embed|style|link)\b/i);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /&quot;/);
  }
  assert.match(mdToHtml(`"따옴표" '홑따옴표' & < >`), /&quot;따옴표&quot; &#39;홑따옴표&#39; &amp; &lt; &gt;/);

  for (const url of [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,test", "vbscript:msgbox(1)",
    "//example.test", "/relative", "#fragment", "https:", "https:///", "http://",
    "javascript&#58;alert(1)", "jav&#x61;script:alert(1)", "https&#58;//example.test",
    "https://example.test/&#34;onclick=alert(1)", "https://example.test/&NewLine;bad",
    'https://example.test/"onclick="alert(1)', "https://example.test/'onmouseover='alert(1)",
    "https://example.test/\u0000bad", "https://example.test/\u0001bad", "https://example.test/\u007fbad",
    "https://example.test/\tbad", "https://example.test/\rbad", "https://example.test/\nbad",
    "https://example.test/%0abad", "https://example.test/%1fbad", "https://example.test/\\bad",
    "https://example.test/space bad",
  ]) {
    const html = mdToHtml(`[주소](${url})`);
    assert.doesNotMatch(html, /<a\b/, `위험한 주소가 링크가 됐다: ${JSON.stringify(url)}`);
    assert.match(html, /주소/);
  }
  for (const url of [
    "https://example.test/source?a=1&b=2", "http://example.test/", "HTTPS://example.test/source",
    "https://example.test/path_(source)?q=%22quoted%22", "https://example.test/a_b**c**",
  ]) {
    const html = mdToHtml(`[**공식** 원문](${url})`);
    assert.ok(html.includes(`href="${url.replace(/&/g, "&amp;")}" target="_blank" rel="noopener noreferrer"`));
    assert.match(html, /style="text-decoration:underline;"/);
    assert.match(html, /<b style="font-weight:bold;">공식<\/b> 원문<\/a>/);
    assert.equal((html.match(/<a\b/g) ?? []).length, 1);
  }

  // 역슬래시 이스케이프는 출처 생성기가 쓰는 문장부호 전체에서 유지한다.
  const punctuation = "\\`*_{}[]()<>#!|";
  const escaped = punctuation.replace(/[\\`*_{}\[\]()<>#!|]/g, "\\$&");
  const escapedHtml = mdToHtml(escaped);
  assert.ok(escapedHtml.includes("\\`*_{}[]()&lt;&gt;#!|"));
  assert.doesNotMatch(escapedHtml, /<(?:b|i|code|a)\b/);
  assert.match(mdToHtml(String.raw`\*별표\* \[링크\](https://example.test)`), /\*별표\* \[링크\]/);
  const source = String.raw`출처: [기관 \[안내\] \*자료\* 원문](https://example.test/source?a=1&b=2) (발표일: 미확인 / 시행일: 미확인 / 귀속·적용기간: 2026년 \(예정\) / 원문 조회: 2026-09-20T00:00:00.000Z)`;
  const sourceHtml = mdToHtml(source);
  assert.match(sourceHtml, />기관 \[안내\] \*자료\* 원문<\/a>/);
  assert.match(sourceHtml, /2026년 \(예정\)/);
  assert.doesNotMatch(sourceHtml, /\\|<b\b/);

  for (const body of [
    '`**강조** *기울임* [주소](https://example.test) <script> " \\*`',
    '``**강조** *기울임* [주소](https://example.test) <script> " \\* `내부` ``',
  ]) {
    const html = mdToHtml(body);
    assert.equal((html.match(/<code\b/g) ?? []).length, 1);
    assert.doesNotMatch(html, /<(?:a|b|i|script)\b/);
    assert.match(html, /\*\*강조\*\* \*기울임\* \[주소\]\(https:\/\/example.test\) &lt;script&gt; &quot; \\\*/);
  }
  assert.match(mdToHtml("**강조 `**코드**` 끝**"), /<b[^>]*>강조 <code[^>]*>\*\*코드\*\*<\/code> 끝<\/b>/);
  assert.match(mdToHtml("`a  b\tc ** d`"), />a  b\tc \*\* d<\/code>/);
  assert.match(mdToHtml("**두 번째 문장이다. **"), /<b style="font-weight:bold;">두 번째 문장이다\.<\/b>/);
  assert.ok(mdToHtml("\u00000\u0000 `그대로` \\*").includes("\u00000\u0000"), "사용자 문자열이 내부 토큰으로 해석되면 안 된다");

  for (const marker of ["```", "~~~~", "````", "~~~"]) {
    const code = `${marker}html\n:::quote\n<script>\n\n::: \n**그대로**\n${marker}\n\n뒤 문장이다.`;
    const html = mdToHtml(code);
    assert.equal((html.match(/<pre\b/g) ?? []).length, 1);
    assert.doesNotMatch(html, /<blockquote|<script|<b\b/);
    assert.match(html, /:::quote<br>&lt;script&gt;<br><br>::: <br>\*\*그대로\*\*/);
    assert.match(html, /<p[^>]*>뒤 문장이다\.<\/p>/);
  }
  const longFence = mdToHtml("````text\n```\n~~~\n```not-a-close\n:::quote\n`````\n끝");
  assert.match(longFence, /```<br>~~~<br>```not-a-close<br>:::quote<\/code>/);
  assert.match(longFence, />끝<\/p>/);
  assert.match(mdToHtml("   ~~~txt\n들여쓴 코드\n   ~~~"), /class="language-txt"/);
  for (const lang of ['html" onclick="alert(1)', "html' onmouseover='alert(1)", "<img src=x>"]) {
    const html = mdToHtml(`~~~${lang}\n내용\n~~~`);
    assert.doesNotMatch(html, /class=|onclick=|onmouseover=|<img/);
    assert.match(html, />내용<\/code>/);
  }

  const quote = mdToHtml(":::quote\n첫 원문 문장이다.\n이어지는 원문이다.\n\n둘째 원문 문장이다.\n:::");
  assert.match(quote, /<blockquote[^>]*><p[^>]*>첫 원문 문장이다\. 이어지는 원문이다\.<\/p>/);
  assert.ok(quote.includes(`</p>${spacer}<p style="${paragraphStyle}">둘째 원문 문장이다.</p></blockquote>`));
  assert.doesNotMatch(quote, /text-align:center/);
  for (const type of ["tip", "warn", "info", "stat", "compare", "keypoint", "diagram vertical", "unknown"]) {
    const html = mdToHtml(`:::${type}\n첫 내용이다.\n\n둘째 내용이다.\n:::`);
    assert.doesNotMatch(html, /<blockquote|<svg|<table|:::/);
    assert.ok(html.includes(`<p style="${paragraphStyle}">첫 내용이다.</p>${spacer}<p style="${paragraphStyle}">둘째 내용이다.</p>`));
  }
  for (const input of ["```", "~~~js", "```js\n남는 내용\n:::quote\n끝", ":::quote", ":::quote\n남는 내용\n\n끝", ":::bad invalid syntax\n남는 내용\n끝"]) {
    const html = mdToHtml(input);
    assert.ok(html.includes(input.split("\n")[0]), "닫히지 않은 펜스 표지가 사라졌다");
    if (input.includes("남는 내용")) assert.match(html, /남는 내용/);
    if (input.endsWith("끝")) assert.match(html, /끝/);
  }
  const nestedFence = mdToHtml(":::quote\n```\n::: \n코드 안 내용\n```\n인용 끝\n:::\n\n본문 끝");
  assert.match(nestedFence, /코드 안 내용/);
  assert.match(nestedFence, /인용 끝[\s\S]*<\/blockquote>/);
  assert.match(nestedFence, /<p[^>]*>본문 끝<\/p>/);

  for (const start of [0, 1, 4]) {
    const html = mdToHtml(`${start}. 첫 항목\n${start + 1}. 둘째 항목\n목록 뒤 문장\n\n다른 문단`);
    assert.equal((html.match(/<ol\b/g) ?? []).length, 1);
    assert.equal((html.match(/<li\b/g) ?? []).length, 2);
    if (start !== 1) assert.ok(html.includes(`<ol start="${start}"`));
    assert.match(html, /<\/ol>\s*<p[^>]*>&nbsp;<\/p>\s*<p[^>]*>목록 뒤 문장<\/p>/);
    assert.doesNotMatch(html, /<ol[^>]*>[\s\S]*?<p[^>]*>[\s\S]*?<\/ol>/);
  }
  const solitary = mdToHtml("4. 첫 문단\n\n5. 둘째 문단");
  assert.doesNotMatch(solitary, /<ol|<li/);
  assert.match(solitary, />4\. 첫 문단<\/p>/);
  assert.match(solitary, />5\. 둘째 문단<\/p>/);

  // 렌더링만 바뀐다. 이미지 경계·저장 정규화·출처 꼬리와 연속 목록 원자성은 그대로다.
  const paragraphs = Array.from({ length: 18 }, (_, i) => `${"가".repeat(58)}${String(i + 1).padStart(2, "0")}.`);
  const body = paragraphs.join("\n\n");
  const before = splitBodyForImages(body);
  mdToHtml(body);
  assert.deepEqual(splitBodyForImages(body), before);
  assert.deepEqual(before.map((segment) => segment.md), [paragraphs.slice(0, 7).join("\n\n"), paragraphs.slice(7, 14).join("\n\n"), paragraphs.slice(14).join("\n\n")]);
  assert.deepEqual(before.map((segment) => segment.sectionIndex), [-1, 0, 1]);
  assert.equal(countBodyChars(paragraphs[0]), 61);
  const withSource = splitBodyForImages(`${body}\n\n${source}`);
  assert.deepEqual(withSource.filter((segment) => !segment.isClosing), before);
  assert.equal(withSource.at(-1)?.md, source);
  assert.equal(withSource.at(-1)?.label, "출처");
  assert.deepEqual(imageSlotsForBody(`${body}\n\n${source}`), imageSlotsForBody(body));
  const atomic = `4. ${"가".repeat(250)}\n5. ${"나".repeat(250)}`;
  assert.deepEqual(splitIntoParagraphUnits(`도입\n\n${atomic}\n\n맺음`), ["도입", atomic, "맺음"]);
  assert.ok(splitBodyForImages(`도입\n\n${atomic}\n\n맺음`).some((segment) => segment.md.includes(atomic)));
  assert.equal(normalizeGeneratedMarkdown("> 요약\n\n본문이다.\n\n:::quote\n본문이다.\n:::\n\n**강조. **"), "본문이다.\n\n\n**강조.**");
}
