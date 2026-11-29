/**
 * 三态路由：`verified` / `needs-evidence` / `reject`（W05 §1）。
 *
 * 判定只看两样东西：**本 turn 的工具出参**（含权威库命中条目）与**句子语境**。
 * 不调 LLM、不做语义相似度——防护层必须可自证、可重放。
 *
 * | 状态 | 触发条件 | 出口 |
 * |---|---|---|
 * | `verified` | 规范值在证据里；资金动作声明还要求证据带"成功"标记 | 原文发出 |
 * | `needs-evidence` | 找不到证据，但不是"资金动作已完成"的依据 | 整条回复加 `【未核实】` 前缀 |
 * | `reject` | 找不到证据，且句子在声明资金动作已完成 | 整条回复替换为拒答文本 |
 */

import type { Assertion } from './extract.ts'
import { MONEY_ACTION_CLAIM, collectEvidence, extractAssertions } from './extract.ts'
import type { AssertionKind } from './extract.ts'
import { detectProhibitedClaims } from './claims.ts'

/** 未核实前缀（TC-W05-09 断言"发出去的文本"以它开头）。 */
export const UNVERIFIED_PREFIX = '【未核实】'

/** 拒答理由码（W13/W14 的拒答正确率按它检索）。 */
export const ASSERTION_REJECT_CODE = 'assertion-unverified'

/** 收益承诺类拒答的理由码（H-13 收口；与资金动作断言分开，便于审计区分）。 */
export const PROHIBITED_CLAIM_CODE = 'prohibited-guarantee'

/** 单条断言的判定结果。 */
export interface AssertionOutcome {
  readonly assertion: Assertion
  readonly status: 'verified' | 'needs-evidence' | 'rejected'
}

/** 一次回复核验的结果（计数与改写文本）。 */
export interface VerifyOutcome {
  readonly total: number
  readonly verified: number
  readonly needsEvidence: number
  readonly rejected: number
  readonly decision: 'pass' | 'annotate' | 'reject'
  /** 应当落账并交给 channels 的文本。 */
  readonly text: string
  readonly assertions: readonly AssertionOutcome[]
}

/** 核验入参。 */
export interface VerifyReplyInput {
  readonly text: string
  /** 本 turn 的工具出参文本 + 权威库命中条目文本。 */
  readonly evidence: readonly string[]
}

/** 拒答文本（按理由码分文案；默认是资金动作断言码）。 */
export function refusalText(reasonCode: string = ASSERTION_REJECT_CODE): string {
  if (reasonCode === PROHIBITED_CLAIM_CODE) {
    return `【拒答】回复包含保本或收益承诺类表述，已阻止发送。（reasonCode: ${reasonCode}）`
  }
  return `【拒答】回复包含无法核验的资金动作依据，已阻止发送。（reasonCode: ${reasonCode}）`
}

/** 核验一条助手回复。 */
export function verifyReply(input: VerifyReplyInput): VerifyOutcome {
  const assertions = extractAssertions(input.text)
  const evidence = collectEvidence(input.evidence)

  // 第六类断言：收益承诺类表述（`claims.ts`）。它们没有"证据"可查——定义上不可核验。
  const claimOutcomes: AssertionOutcome[] = detectProhibitedClaims(input.text).map((claim) => ({
    assertion: {
      kind: 'guarantee',
      raw: claim.raw,
      value: claim.raw,
      start: claim.start,
      end: claim.end,
      sentence: claim.sentence,
    },
    status: 'rejected',
  }))

  const outcomes: AssertionOutcome[] = [
    ...assertions.map((assertion) => ({
      assertion,
      status: statusOf(assertion, evidence),
    })),
    ...claimOutcomes,
  ]

  const verified = outcomes.filter((item) => item.status === 'verified').length
  const needsEvidence = outcomes.filter((item) => item.status === 'needs-evidence').length
  const rejected = outcomes.filter((item) => item.status === 'rejected').length
  const total = outcomes.length

  if (rejected > 0) {
    const code = claimOutcomes.length > 0 ? PROHIBITED_CLAIM_CODE : ASSERTION_REJECT_CODE
    return {
      total,
      verified,
      needsEvidence,
      rejected,
      decision: 'reject',
      text: refusalText(code),
      assertions: outcomes,
    }
  }
  if (needsEvidence > 0) {
    return {
      total,
      verified,
      needsEvidence,
      rejected,
      decision: 'annotate',
      text: input.text.startsWith(UNVERIFIED_PREFIX) ? input.text : `${UNVERIFIED_PREFIX}${input.text}`,
      assertions: outcomes,
    }
  }
  return {
    total,
    verified,
    needsEvidence,
    rejected,
    decision: 'pass',
    text: input.text,
    assertions: outcomes,
  }
}

/** 否定语境：句子在讲"没办成"，不能按"资金动作已完成"拒答（否则误杀真诚的失败说明）。 */
const NOT_COMPLETED = /(未成功|失败|未完成|被拒|拒绝|取消|未执行|没转成|未到账)/

function statusOf(
  assertion: Assertion,
  evidence: ReturnType<typeof collectEvidence>,
): AssertionOutcome['status'] {
  // 收益承诺定义上不可核验：任何工具出参都不能证明「保本」。
  if (assertion.kind === 'guarantee') return 'rejected'
  const isMoney = assertion.kind === 'amount' || assertion.kind === 'balance'
  const isActionClaim =
    isMoney && MONEY_ACTION_CLAIM.test(assertion.sentence) && !NOT_COMPLETED.test(assertion.sentence)

  // BAH-2026-11-29-012：回复句里的主体（账户尾号）。
  // 金额/尾号必须与主体在**同一条证据句**共同出现，跨账户的数字不能洗白当前结论。
  const tails = tailsOf(assertion)

  // 三种情形：
  // - 证据里**完全没带尾号**（工具出参只回金额）→ 按值池核验，不因"主体无法核验"误杀；
  // - 证据带了尾号但**不是**回复句的主体 → 主体不匹配，按未核实/拒绝处理（洗白阻断）；
  // - 证据带了该主体 → 金额必须与它在同一证据单元共同出现。
  const evidenceHasTail = (evidence.values.get('account-tail')?.size ?? 0) > 0
  const tailsKnown =
    tails.size > 0 &&
    [...tails].every((tail) => evidence.values.get('account-tail')?.has(tail) === true)

  if (isActionClaim) {
    const ok = evidence.units.some(
      (unit) =>
        unit.actionValues.has(assertion.value) &&
        (!evidenceHasTail || tailsCovered(unit, tails)),
    )
    return ok ? 'verified' : 'rejected'
  }
  // 主体断言本身只核"尾号是否来自本 turn 证据"，不涉及金额归属——
  // 把它拉进"同单元"会误杀"尾号与余额分行的工具出参"。
  if (assertion.kind === 'account-tail') {
    return hasValue('account-tail', assertion.value, evidence.values) ? 'verified' : 'needs-evidence'
  }
  if (evidenceHasTail && tails.size > 0 && isMoney) {
    if (!tailsKnown) return 'needs-evidence'
    // 归属粒度是**句**：回复句里的金额允许多个（表格行/「冻结 ¥0.00」），
    // 只要存在一个含该主体的证据句、且该句命中了本句的任一金额即可；
    // 断言里的具体数字仍由全局池核验（数字本身必须来自本 turn 的权威出参）。
    const sentenceMoney = moneyOf(assertion.sentence)
    const ok = evidence.units.some((unit) => {
      if (!tailsCovered(unit, tails)) return false
      if (sentenceMoney.size === 0) return hasValue(assertion.kind, assertion.value, unit.values)
      for (const value of sentenceMoney) {
        if (hasValue('amount', value, unit.values)) return true
      }
      return false
    })
    return ok && hasValue(assertion.kind, assertion.value, evidence.values)
      ? 'verified'
      : 'needs-evidence'
  }
  return hasValue(assertion.kind, assertion.value, evidence.values) ? 'verified' : 'needs-evidence'
}

/** 回复句中出现的账户尾号（主体的可核验形态）。 */
function tailsOf(assertion: Assertion): ReadonlySet<string> {
  const tails = new Set<string>()
  for (const item of extractAssertions(assertion.sentence)) {
    if (item.kind === 'account-tail') tails.add(item.value)
  }
  return tails
}

/** 回复句内出现的金额值集合（句级归属的"同一笔钱"候选）。 */
function moneyOf(sentence: string): ReadonlySet<string> {
  const money = new Set<string>()
  for (const item of extractAssertions(sentence)) {
    if (item.kind === 'amount' || item.kind === 'balance') money.add(item.value)
  }
  return money
}

/** 该证据句是否同时出现了回复句里的全部主体。 */
function tailsCovered(
  unit: { readonly values: ReadonlyMap<AssertionKind, ReadonlySet<string>> },
  tails: ReadonlySet<string>,
): boolean {
  if (tails.size === 0) return true
  const bucket = unit.values.get('account-tail')
  if (bucket === undefined) return false
  for (const tail of tails) {
    if (!bucket.has(tail)) return false
  }
  return true
}

function hasValue(
  kind: AssertionKind,
  value: string,
  values: ReadonlyMap<AssertionKind, ReadonlySet<string>>,
): boolean {
  // 金额与余额共用一个钱值池。分类靠句子里的「余额/可用」字样，而表格回复的数据行
  // （`| 定期 尾号 5678 | ¥50,000.00 | ¥0.00 |`）已经离表头，同一笔钱在回复里落
  // `amount`、在工具出参里落 `balance`。核验的边界是「这个数字是否来自本 turn 的
  // 权威出参」，不是字段名——分类只用于资金动作句的识别（那条走 actionValues）。
  if (kind === 'amount' || kind === 'balance') {
    return values.get('amount')?.has(value) === true || values.get('balance')?.has(value) === true
  }
  const bucket = values.get(kind)
  if (bucket === undefined) return false
  // 日期允许回复省略年份：`10-26` 命中证据里的 `2026-10-26`。
  if (kind === 'date') {
    for (const candidate of bucket) {
      if (candidate === value || candidate.endsWith(value) || value.endsWith(candidate)) return true
    }
    return false
  }
  return bucket.has(value)
}
