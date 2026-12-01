/**
 * 短 id 生成。
 *
 * 放在 core 而不是 domain：domain 层刻意只放类型、不放运行时值。
 */

let seq = 0;

export function newId(prefix = "id"): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36).padStart(4, "0")}`;
}

/** 只给测试用：重置计数器。 */
export function resetIdCounter(): void {
  seq = 0;
}
