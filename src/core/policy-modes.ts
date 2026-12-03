/**
 * 策略名的跨层词汇。
 *
 * 为什么单独一个模块：`readonly` / `ask` / `allow` 只决定"要不要审批"，
 * 而 `trust`（完全信任）**还会把沙箱抬到 danger-full-access** —— 于是两处都要认识这个名字：
 *   - `adapters/policy.ts`：把名字翻译成 Policy 函数；
 *   - `core/loop.ts`：按名字决定本次调用的生效沙箱模式。
 * 放 core 是因为 loop 不能反向依赖 adapters（分层单向：domain → core → adapters/tools → cli → main）。
 */

/** 四档策略。`trust` = 完全信任：不审批、无路径围栏、本机全盘读写删改。 */
export type PolicyName = "readonly" | "ask" | "allow" | "trust";

export const POLICY_NAMES: readonly PolicyName[] = ["readonly", "ask", "allow", "trust"];

/** 接受历史别名：readonly / read-only；trust / full-trust / full_trust / fulltrust。 */
export function normalizePolicyName(raw: string | undefined | null): PolicyName | undefined {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "readonly":
    case "read-only":
      return "readonly";
    case "ask":
      return "ask";
    case "allow":
      return "allow";
    case "trust":
    case "full-trust":
    case "full_trust":
    case "fulltrust":
      return "trust";
    default:
      return undefined;
  }
}

/**
 * 是否是完全信任策略。
 *
 * 语义（README §4.2 有完整说明）：
 *   - 策略层：所有 risk 直接放行，且**不挂路径围栏**（任意绝对路径都放行）；
 *   - 沙箱层：生效模式恒为 `danger-full-access`（会话里 `/sandbox` 切换的模式被它盖住），
 *     写文件不再走"逐次申请升权"，shell 也不再要求沙箱后端。
 *
 * 这一档**只由用户显式选择**生效（`--policy trust` / `/policy trust` / `HARNESS_POLICY=trust`），
 * 默认仍然是 `ask`。
 */
export function isTrustPolicy(raw: string | undefined | null): boolean {
  return normalizePolicyName(raw) === "trust";
}
