/**
 * 锚点关键词提示。
 *
 * 设计原则：**正则不负责判断，只负责提醒**。
 * 命中时插入一条 developer 消息让模型自己看一眼，是否固化仍由模型决定。
 * 所以误报很便宜（模型会忽略），漏报才是真正的损失。
 *
 * 这条提示和"约束锚点"机制分离，是因为它属于提示词工程，机制属于日志层。
 */

const ZH = /(原则|重要|关键|不能忘|别忘|记住|记牢|永久|始终|永远|一律|硬性|必须|禁止|不许|不得|不要再|一定要|规矩|偏好|我只用|我不要|关心|底线|铁律|约束|习惯)/i;
const EN = /(principle|always|never|must not|do not ever|important|remember|constraint|preference|rule)/i;

export function shouldHintAnchor(text: string): boolean {
  return ZH.test(text) || EN.test(text);
}

export const ANCHOR_HINT_TEXT =
  "【系统提醒】上一条用户输入里可能包含需要长期遵守的约束或偏好。如果其中确实有不应遗忘的原则、" +
  "禁止项、硬性要求或长期偏好，请调用 anchor 工具把它固化成一句完整、可独立理解的句子；" +
  "如果那只是一次性的任务描述或随口一提，就正常处理，不要固化。";
