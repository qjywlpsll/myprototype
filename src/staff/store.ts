/**
 * 员工注册表（Host 级文件）。
 *
 * 为什么单独放 `sessions/staff/registry.json` 而不是写进某个会话日志：
 * 员工是**跨会话的宿主状态**（和 schedules.json 同类），不能被"当前对话是哪一个会话"绑定。
 * 会话日志仍然只追加、只由 loop 写；员工身份变更走这个旁挂文件（原子替换）。
 *
 * 并发假设：单机单宿主为主；Web 和 CLI 同时写时用"最后写入者赢"，
 * 与 schedules.json 的现状一致（真要跨进程严格串行时，再加目录锁——见 03-queue.md）。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../core/paths.ts";
import { EMPTY_REGISTRY, type Employee, type StaffRegistry } from "./types.ts";

export function staffDir(dir: string = SESSIONS_DIR): string {
  return path.join(dir, "staff");
}

function registryPath(dir: string): string {
  return path.join(staffDir(dir), "registry.json");
}

/** 读注册表；文件不存在/损坏都返回空表（员工列表挂了不该拖垮宿主启动）。 */
export function readRegistry(dir: string = SESSIONS_DIR): StaffRegistry {
  const file = registryPath(dir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { ...EMPTY_REGISTRY, employees: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StaffRegistry>;
    const employees = Array.isArray(parsed.employees)
      ? parsed.employees.filter((e): e is Employee => Boolean(e && typeof e.id === "string" && typeof e.sessionId === "string"))
      : [];
    return { version: 1, employees };
  } catch {
    return { ...EMPTY_REGISTRY, employees: [] };
  }
}

/** 原子写：先写 `<pid>.tmp` 再 rename，避免半截 JSON 让员工列表整页读不出来。 */
export function writeRegistry(registry: StaffRegistry, dir: string = SESSIONS_DIR): void {
  const file = registryPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function findEmployee(registry: StaffRegistry, nameOrId: string): Employee | undefined {
  const key = nameOrId.trim().toLowerCase();
  return registry.employees.find((e) => e.id.toLowerCase() === key || e.name.toLowerCase() === key);
}

/** 一次性更新某个员工并落盘；找不到返回 undefined。 */
export function updateEmployee(
  id: string,
  patch: Partial<Employee>,
  dir: string = SESSIONS_DIR,
): Employee | undefined {
  const registry = readRegistry(dir);
  const idx = registry.employees.findIndex((e) => e.id === id);
  if (idx < 0) return undefined;
  const next: Employee = { ...registry.employees[idx]!, ...patch, lastActiveAt: new Date().toISOString() };
  registry.employees[idx] = next;
  writeRegistry(registry, dir);
  return next;
}
