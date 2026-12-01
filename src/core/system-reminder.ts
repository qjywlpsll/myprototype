/**
 * `<system-reminder>` 框的公共工具。
 *
 * 为什么单独一个文件：0.5 之后有两个地方会渲染这个框 ——
 *   - 运行时上下文（时间/耗时/进度，每请求一条）；
 *   - 系统提示词（环境段里的 cwd 等用户可控值）。
 *
 * 两边都需要**同一套转义规则**：内容里的 `</system-reminder>` 必须被中和，
 * 否则一个恶意目录名就能提前闭合框体，把后面的内容变成"普通用户发言"。
 * 规则只写一份，才不会两边漂移。
 */

/** 把内容里所有 `</system-reminder>`（含大小写/多余空格）转义成 `<\/system-reminder>`。 */
export function neutralizeClosingTag(text: string): string {
  return text.replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`);
}

/**
 * 用框包住正文。正文会先转义，**顺序不能反**（反了会把自己加的闭合标签也转义掉）。
 *
 * @param body 正文
 * @param intro 框内第一段说明（可选）
 */
export function wrapSystemReminder(body: string, intro?: string): string {
  const safe = neutralizeClosingTag(body);
  const head = "<system-reminder>\n";
  const lead = intro ? `${intro}\n\n` : "";
  return `${head}${lead}${safe}\n</system-reminder>`;
}
