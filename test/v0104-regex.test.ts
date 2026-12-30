import { describe, expect, it } from "vitest";
import { RE2JS } from "re2js";
import { MindError } from "../src/types.js";
import {
  GREP_REGEX_MAX_BRANCHES,
  GREP_REGEX_MAX_GROUP_DEPTH,
  GREP_REGEX_MAX_PATTERN_CHARS,
  GREP_REGEX_MAX_PROGRAM_SIZE,
  GREP_REGEX_MAX_QUANTIFIER,
  anyBranchPassesPrefilter,
  branchMaskForPrefilterText,
  compileGrepPlan,
  compileGrepRegexPlan,
  escapeRegexLiteral,
  extractProvableLiteralsForAliasTip,
  foldLineForNfkc,
  foldTextForPrefilter,
  mapNfkcSpanToOrig,
  mapNfkcSpanToOrigAsync,
  matchLineWithPlan,
  needsSlowNfkcSpanMap,
  shellQuoteSingle,
  sliceRegexMatchLine,
  validateGrepPatternInput,
} from "../src/engine/grep-regex.js";
import { foldWithOffsetMap } from "../src/engine/grep.js";

/**
 * All 29 real E2 Agent regex pattern structures (OSS-sanitized entity identifiers,
 * preserving every single regex operator, quantifier, character class, Chinese synonym
 * group, dot wildcard, space-optional, and alternation count verbatim).
 */
const REAL_E2_REGEX_PATTERNS: Array<{
  id: number;
  pattern: string;
  positive: string;
  negative: string;
  expectedBranches: number;
}> = [
  {
    id: 1,
    pattern:
      "代建管理员.*作废|作废.*代建|14,161|14161|14,164 个.*(改密|重置|随机|delete)",
    positive: "批次清单：14,164 个账号已完成随机密码重置",
    negative: "普通管理员账号正常登录",
    expectedBranches: 5,
  },
  {
    id: 2,
    pattern:
      "代建.*(作废|停用|清理)|14,163|acme.agency.*(已执行|生产执行)|随机 ?scrypt",
    positive: "密码迁移采用随机scrypt哈希写入",
    negative: "acme.agency 仅处于方案评审阶段",
    expectedBranches: 4,
  },
  {
    id: 3,
    pattern: "vs:cn:rl:token|Nora.*无 TTL|138 个",
    positive: "Nora 排查发现该 key 长期无 ttl 导致内存堆积",
    negative: "Nora 确认已设置 3600s 过期",
    expectedBranches: 3,
  },
  {
    id: 4,
    pattern:
      "voice-service.*热修|热修.*voice|没有过期时间|无过期|无 TTL|WRONGTYPE|CROSSSLOT",
    positive: "昨晚针对 voice-service 紧急发了一版热修补丁",
    negative: "voice-service 例行健康检查通过",
    expectedBranches: 7,
  },
  {
    id: 5,
    pattern: "cc_connect|cc-connect.*(关掉|停用|关闭|下线|摘掉|删)",
    positive: "今天已把旧入口 cc-connect 彻底删掉",
    negative: "其他模块路由关闭确认",
    expectedBranches: 2,
  },
  {
    id: 6,
    pattern:
      "路由边.*删|删.*路由边|webhook.*关|关.*webhook|停发.*cc.connect|cc_connect 边",
    positive: "通知：即日起停发所有 cc-connect 渠道告警",
    negative: "保留 webhook 回调地址",
    expectedBranches: 6,
  },
  {
    id: 7,
    pattern:
      "Acme Release 项目|发版项目|Release project|发版单写在|发版记录写|发版记录只|发版记录统一|不再使用.*发版|Release Hub",
    positive: "规范变更：后续不再使用旧表做发版登记",
    negative: "例会纪要已同步至项目看板",
    expectedBranches: 9,
  },
  {
    id: 8,
    pattern: "billing-center.*落后|落后.*billing-center|没上的|未上生产",
    positive: "核对 git log 发现 billing-center 仍落后 3 个提交",
    negative: "billing-center 生产版本已追平 main",
    expectedBranches: 4,
  },
  {
    id: 9,
    pattern: "billing-center.*PR|未上南京|真正没上|没上生产",
    positive: "billing-center 还有两个 PR 待合并",
    negative: "南京环境部署完成",
    expectedBranches: 4,
  },
  {
    id: 10,
    pattern: "真正未上|实际未上|没上的|落后.*个提交.*PR|个 PR 未上",
    positive: "统计结果：当前落后 5 个提交，涉及 2 个 PR",
    negative: "所有提交均已上线",
    expectedBranches: 5,
  },
  {
    id: 11,
    pattern: "落后.*(个 ?PR|条 ?PR)|真正没上|真正未上|实际只差|实际没上",
    positive: "对比分支后确认落后 2条PR 未合入",
    negative: "分支完全同步无差异",
    expectedBranches: 5,
  },
  {
    id: 12,
    pattern: "未挂.*策略|没挂|无 securityPolicy|裸奔|穿透",
    positive: "审计告警：后端服务未挂任何 WAF 安全策略",
    negative: "安全策略已绑定并生效",
    expectedBranches: 5,
  },
  {
    id: 13,
    pattern: "分析库.*Alex|Alex.*分析库|Alex.*导数|导数.*Alex|数分团队",
    positive: "已授权 Alex 定时向分析库执行只读同步",
    negative: "Alex 提交了前端样式修改",
    expectedBranches: 5,
  },
  {
    id: 14,
    pattern:
      "alex_chen|Alex Chen.*(同步|导数|分析库)|(同步|导数|分析库).*Alex Chen",
    positive: "定时导数脚本由 Alex Chen 负责维护",
    negative: "Alex Chen 请假一天",
    expectedBranches: 3,
  },
  {
    id: 15,
    pattern:
      "作品公开状态|校验发布状态|下架投稿|未发布投稿|MediaResearch.*大陆中转|按 IP 封",
    positive: "风控日志命中 MediaResearch 经大陆中转节点抓取",
    negative: "MediaResearch 常规爬虫白名单",
    expectedBranches: 6,
  },
  {
    id: 16,
    pattern:
      "MediaResearch.*IP|按 UA 拦|中转出口|community/files.*(鉴权|登录态|修复|下架)",
    positive: "已在网关层为 community/files 接口补齐登录态校验",
    negative: "community/files 静态缓存命中率 99%",
    expectedBranches: 4,
  },
  {
    id: 17,
    pattern:
      "2026-12-05.*(巡检|伪 Done|伪Done|自动)|12-05.*(伪|自动 Done|自动Done|误标)",
    positive: "2026-12-05 06:30 巡检发现状态被自动改写",
    negative: "2026-12-06 例行回归通过",
    expectedBranches: 2,
  },
  {
    id: 18,
    pattern: "自动标成|自动标记完成|自动置为 Done|自动转 Done|合进.*预发",
    positive: "该 PR 合进国内预发分支后触发了 webhook",
    negative: "人工复核后关闭单据",
    expectedBranches: 5,
  },
  {
    id: 19,
    pattern: "12-05.*(巡检|Done)|自动.*Done|被.*标.*Done|误.*Done",
    positive: "工单在未验收前被脚本标成了 Done 状态",
    negative: "验收通过后手动归档",
    expectedBranches: 4,
  },
  {
    id: 20,
    pattern: "伪 Done|伪Done|UNVERIFIED_DONE|2026-12-05.*cn-stage",
    positive: "2026-12-05 合入 cn-stage 后未触发生产发布",
    negative: "2026-12-05 us-prod 发布成功",
    expectedBranches: 4,
  },
  {
    id: 21,
    pattern:
      "自动.{0,12}Done.*cn-stage|cn-stage.*自动.{0,12}Done|合入.{0,6}cn-stage.*Done|12-05 0[6-9]:.*(cn-stage|Done)|12-05.*(自动关单|自动 Done|提前 Done)",
    positive: "12-05 07:15 检测到 cn-stage 分支合并事件",
    negative: "12-05 11:30 检测到 cn-stage 分支合并事件",
    expectedBranches: 5,
  },
  {
    id: 22,
    pattern: "12-05.*Done|cn-stage.*自动|合入 cn-stage|SLA-57",
    positive: "SLA-57 根因已定位并补充拦截",
    negative: "SLA-58 待排期",
    expectedBranches: 4,
  },
  {
    id: 23,
    pattern: "2026-12-05.*(自动|伪|Done)|12-05.*cn-stage.*Done|伪 Done|伪Done",
    positive: "12-05 合并 cn-stage 导致工单提前变 Done",
    negative: "12-04 合并 main 正常发布",
    expectedBranches: 4,
  },
  {
    id: 24,
    pattern: "2026-12-05.*SLA|12-05.*巡检|cn-stage.*自动.*Done|自动 Done",
    positive: "cn-stage 触发器自动将状态改为 Done",
    negative: "us-stage 触发器保持 In Progress",
    expectedBranches: 4,
  },
  {
    id: 25,
    pattern: "canvas-service.*12-22|12-22.*canvas-service|canvas-service-0015[0-5]",
    positive: "Cloud Run revision canvas-service-00153 已就绪",
    negative: "Cloud Run revision canvas-service-00159 已就绪",
    expectedBranches: 3,
  },
  {
    id: 26,
    pattern: "画布.*100%|canvas-service.*100%|全量.*canvas|canvas.*切流",
    positive: "canvas-service 已完成 100% 流量切换",
    negative: "canvas-service 维持 10% 灰度",
    expectedBranches: 4,
  },
  {
    id: 27,
    pattern: "语音模型.*审核|音频审核|审核被拒|审核拒绝|SensitiveContent",
    positive: "接口返回错误码 SensitiveContent 触发重试跳过",
    negative: "音频转码耗时 120ms",
    expectedBranches: 5,
  },
  {
    id: 28,
    pattern: "00023-kij|websocket-service.*on-call|后端 on-call|后端值班",
    positive: "websocket-service 告警升级至后端 on-call 群",
    negative: "websocket-service 连接数平稳",
    expectedBranches: 4,
  },
  {
    id: 29,
    pattern:
      "websocket-service.*(取消|误触|误建|误提交|多触发|手滑)|误.{0,6}构建|值班",
    positive: "排查确认是开发误触发了一次构建流水线",
    negative: "排查确认是一次计划内定时构建流水线",
    expectedBranches: 3,
  },
];

describe("v0.10.4 Track 1 — Restricted RE2 AST, Prefilter & Unicode Soundness", () => {
  it("1. Compiles and accurately matches/rejects all 29 real E2 Agent regex structures", () => {
    expect(REAL_E2_REGEX_PATTERNS).toHaveLength(29);
    for (const tc of REAL_E2_REGEX_PATTERNS) {
      const plan = compileGrepRegexPlan(tc.pattern);
      expect(plan.dialect).toBe("re2-v1");
      expect(plan.branches.length, `case #${tc.id}`).toBe(tc.expectedBranches);
      expect(plan.totalProgramSize, `case #${tc.id} programSize`).toBeLessThanOrEqual(
        GREP_REGEX_MAX_PROGRAM_SIZE,
      );

      // Prefilter MUST NOT reject positive sample
      expect(
        anyBranchPassesPrefilter(plan, [tc.positive]),
        `case #${tc.id} prefilter positive`,
      ).toBe(true);

      const posHit = matchLineWithPlan(plan, tc.positive);
      expect(posHit, `case #${tc.id} positive match`).not.toBeNull();
      expect(posHit!.matchedPatterns.length).toBeGreaterThanOrEqual(1);

      const negHit = matchLineWithPlan(plan, tc.negative);
      expect(negHit, `case #${tc.id} negative non-match`).toBeNull();
    }
  });

  it("2. Evaluates top-level branches independently (foo|foobar matches BOTH branches on foobar)", () => {
    const plan = compileGrepRegexPlan("foo|foobar|bar.*baz");
    const hit1 = matchLineWithPlan(plan, "prefix foobar suffix");
    expect(hit1).not.toBeNull();
    expect(hit1!.matchedBranchIndices).toEqual([0, 1]);
    expect(hit1!.matchedPatterns).toEqual(["foo", "foobar"]);
    expect(hit1!.branchMask).toBe(0b011);

    const hit2 = matchLineWithPlan(plan, "foobar and baz");
    expect(hit2).not.toBeNull();
    expect(hit2!.matchedBranchIndices).toEqual([0, 1, 2]);
    expect(hit2!.matchedPatterns).toEqual(["foo", "foobar", "bar.*baz"]);
    expect(hit2!.branchMask).toBe(0b111);

    // Capturing groups inside a branch are compiled as non-capturing and belong to their outer branch only
    const planGrp = compileGrepRegexPlan("cc-connect.*(关掉|停用)");
    expect(planGrp.branches).toHaveLength(1);
    expect(planGrp.branches[0]!.re2Pattern).toBe("cc-connect.*(?:关掉|停用)");
    const hitGrp = matchLineWithPlan(planGrp, "cc-connect 已停用");
    expect(hitGrp!.matchedPatterns).toEqual(["cc-connect.*(关掉|停用)"]);
  });

  it("3. Handles \\| literal pipe semantics vs unescaped | alternation", () => {
    const litPipe = compileGrepRegexPlan("a\\|b");
    expect(litPipe.branches).toHaveLength(1);
    expect(litPipe.isAllPureLiteral).toBe(true);
    expect(litPipe.branches[0]!.pureLiteralText).toBe("a|b");

    expect(matchLineWithPlan(litPipe, "exact a|b match")).not.toBeNull();
    expect(matchLineWithPlan(litPipe, "only a here")).toBeNull();
    expect(matchLineWithPlan(litPipe, "only b here")).toBeNull();

    // Escaped pipe inside a larger regex stays literal
    const mixed = compileGrepRegexPlan("foo\\|bar|baz.*qux");
    expect(mixed.branches).toHaveLength(2);
    expect(matchLineWithPlan(mixed, "foo|bar")).not.toBeNull();
    expect(matchLineWithPlan(mixed, "foo")).toBeNull();
    expect(matchLineWithPlan(mixed, "baz 123 qux")).not.toBeNull();
  });

  it("4. Enforces leading inline flags (?i)/(?-i) and rejects conflicts & mid-pattern flags", () => {
    const ciDefault = compileGrepRegexPlan("Redis");
    expect(ciDefault.caseSensitive).toBe(false);
    expect(matchLineWithPlan(ciDefault, "redis")).not.toBeNull();

    const ciInline = compileGrepRegexPlan("(?i)Redis");
    expect(ciInline.caseSensitive).toBe(false);
    expect(ciInline.leadingInlineFlag).toBe("(?i)");
    expect(matchLineWithPlan(ciInline, "REDIS")).not.toBeNull();

    const csInline = compileGrepRegexPlan("(?-i)Redis");
    expect(csInline.caseSensitive).toBe(true);
    expect(csInline.leadingInlineFlag).toBe("(?-i)");
    expect(matchLineWithPlan(csInline, "Redis")).not.toBeNull();
    expect(matchLineWithPlan(csInline, "redis")).toBeNull();

    // Explicit -s + (?i) MUST reject with INVALID_INPUT
    expect(() =>
      compileGrepRegexPlan("(?i)Redis", { caseSensitive: true }),
    ).toThrow(MindError);

    // Explicit -s + (?-i) agrees cleanly
    const csBoth = compileGrepRegexPlan("(?-i)Redis", { caseSensitive: true });
    expect(csBoth.caseSensitive).toBe(true);

    // Explicit -F / literal treats (?i)Redis as literal text
    const fixed = compileGrepPlan("(?i)Redis", { literal: true });
    expect(fixed.dialect).toBe("fixed-v1");
    expect(matchLineWithPlan(fixed, "prefix (?i)redis suffix")).not.toBeNull();
    expect(matchLineWithPlan(fixed, "plain redis")).toBeNull();

    // Mid-pattern, scoped, duplicate, or unsupported inline flags MUST reject
    for (const bad of [
      "foo(?i)bar",
      "(?i:foo)",
      "(?-i:foo)",
      "(?s)foo",
      "(?m)foo",
      "(?U)foo",
      "(?im)foo",
      "(?i-m)foo",
      "(?i)(?i)foo",
      "(?i)(?-i)foo",
      "(?i)",
      "(?-i)",
    ]) {
      let thrown: unknown;
      try {
        compileGrepRegexPlan(bad);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, `reject inline flag "${bad}"`).toBeInstanceOf(MindError);
      expect((thrown as MindError).code).toBe("INVALID_INPUT");
    }
  });

  it("5. Rejects degenerate, unsafe, unsupported, and syntax-broken regexes with INVALID_INPUT (zero silent fallback)", () => {
    const mustReject: Array<[string, string]> = [
      ["empty string", ""],
      ["whitespace only", "   "],
      ["multiline pattern", "foo\nbar"],
      ["raw > 256 chars", "a".repeat(GREP_REGEX_MAX_PATTERN_CHARS + 1)],
      ["> 16 top-level branches", Array.from({ length: GREP_REGEX_MAX_BRANCHES + 1 }, (_, i) => `ab${i}`).join("|")],
      ["> 32 total alternations", `pre(?:${Array.from({ length: 33 }, (_, i) => `a${i}`).join("|")})`],
      ["group depth > 12", `${"(".repeat(GREP_REGEX_MAX_GROUP_DEPTH + 1)}ab${")".repeat(GREP_REGEX_MAX_GROUP_DEPTH + 1)}`],
      ["wildcard .*", ".*"],
      ["wildcard .+", ".+"],
      ["anchor ^", "^"],
      ["anchor $", "$"],
      ["optional a?", "a?"],
      ["star a*", "a*"],
      ["degenerate branch a|.*", "aa|.*"],
      ["single-char branch a|bb", "a|bb"],
      ["bounded wildcard .{0,10}", ".{0,10}"],
      ["bounded wildcard .{2,}", ".{2,}"],
      ["negated class [^\\n]+", "[^x]+"],
      ["negated class [^a]{2}", "[^a]{2}"],
      ["single char class [P0]", "[P0]"],
      ["single \\d", "\\d"],
      ["broad \\w+", "\\w+"],
      ["whitespace \\s{2}", "\\s{2}"],
      ["broad range [a-z]{3}", "[a-z]{3}"],
      ["huge quantifier a{100000}", "a{100000}"],
      ["quantifier > 64", `a{0,${GREP_REGEX_MAX_QUANTIFIER + 1}}`],
      ["(a|b){500}", "(a|b){500}"],
      ["nested expansion > 512", "((aa|bb){16}){16}"],
      ["reversed range {5,2}", "ab{5,2}"],
      ["positive lookahead", "foo(?=bar)"],
      ["negative lookahead", "foo(?!bar)"],
      ["positive lookbehind", "(?<=foo)bar"],
      ["negative lookbehind", "(?<!foo)bar"],
      ["named capture (?P<x>)", "(?P<name>foo)"],
      ["named capture (?<x>)", "(?<name>foo)"],
      ["backreference \\1", "(foo)\\1"],
      ["backreference \\2", "(foo)(bar)\\2"],
      ["unclosed [P0", "[P0"],
      ["unclosed foo(", "foo("],
      ["unmatched foo)", "foo)"],
      ["stacked C++", "C++"],
      ["possessive a*+", "aa*+"],
      ["trailing backslash", "foo\\"],
      ["empty branch |foo", "|foo"],
      ["empty branch foo|", "foo|"],
      ["empty branch foo||bar", "foo||bar"],
      ["empty group branch", "foo(bar|)"],
      ["empty group ()", "foo()bar"],
      ["newline escape \\n", "foo\\nbar"],
      ["Unicode property \\p{Han}", "\\p{Han}{2}"],
      ["quantified anchor ^*", "^*foo"],
    ];

    for (const [desc, pat] of mustReject) {
      let thrown: unknown;
      try {
        compileGrepRegexPlan(pat);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, `must reject [${desc}]: ${pat}`).toBeInstanceOf(MindError);
      expect((thrown as MindError).code, `error code for [${desc}]`).toBe("INVALID_INPUT");
    }

    // Valid specificity >= 2 edge cases MUST succeed
    expect(compileGrepRegexPlan("\\d{2}").branches[0]!.minSpecificity).toBe(2);
    expect(compileGrepRegexPlan("\\d{3}").branches[0]!.minSpecificity).toBe(3);
    expect(compileGrepRegexPlan("P[0-3]").branches[0]!.minSpecificity).toBe(2);
    expect(
      compileGrepRegexPlan(`${"(".repeat(GREP_REGEX_MAX_GROUP_DEPTH)}ab${")".repeat(GREP_REGEX_MAX_GROUP_DEPTH)}`).branches.length,
    ).toBe(1);
    expect(compileGrepRegexPlan("id.{0,64}id.{0,64}id.{0,64}timeout").totalProgramSize).toBeLessThanOrEqual(512);
  });

  it("6. Unicode differential soundness: Greek Σ/σ/ς, Turkish İ, NFKC ligatures ﬁ+, fullwidth １２/｜, surrogate pairs, combining marks", () => {
    // (a) Greek Sigma Σ vs final sigma ς (case-insensitive):
    // MUST NOT falsely exclude 'ςx3' in prefilter or pure-literal fast path!
    const sigmaRegex = compileGrepRegexPlan("Σx[0-9]+");
    expect(anyBranchPassesPrefilter(sigmaRegex, ["prefix ςx3 suffix"])).toBe(true);
    const sigmaHit = matchLineWithPlan(sigmaRegex, "prefix ςx3 suffix");
    expect(sigmaHit).not.toBeNull();
    expect("prefix ςx3 suffix".slice(sigmaHit!.origStart, sigmaHit!.origEnd)).toBe("ςx3");

    // Pure literal with Greek Σ must NOT take unsafe JS toLowerCase fast path
    const sigmaLit = compileGrepRegexPlan("ΣΩ");
    expect(sigmaLit.isAllPureLiteral).toBe(false);
    expect(anyBranchPassesPrefilter(sigmaLit, ["ςω"])).toBe(true);
    expect(matchLineWithPlan(sigmaLit, "ςω")).not.toBeNull();

    // (b) Turkish İ (U+0130) must NOT cause false positive on ASCII literal 'ai'
    const aiPlan = compileGrepRegexPlan("ai");
    expect(aiPlan.isAllPureLiteral).toBe(true);
    expect(RE2JS.compile("ai", RE2JS.CASE_INSENSITIVE).test("a\u0130")).toBe(false);
    expect(matchLineWithPlan(aiPlan, "a\u0130")).toBeNull();
    expect(matchLineWithPlan(aiPlan, "AI")).not.toBeNull();

    // (c) Kelvin sign K (U+212A) and long s ſ (U+017F) normalize under NFKC to K/s
    const ksPlan = compileGrepRegexPlan("ks");
    expect(anyBranchPassesPrefilter(ksPlan, ["\u212A\u017F"])).toBe(true);
    expect(matchLineWithPlan(ksPlan, "\u212A\u017F")).not.toBeNull();

    // (d) NFKC ligature ﬁ+ MUST wrap in (?:fi)+ so quantifier applies to entire ligature
    const ligPlan = compileGrepRegexPlan("ﬁ+");
    expect(ligPlan.branches[0]!.re2Pattern).toBe("(?:fi)+");
    const ligHit = matchLineWithPlan(ligPlan, "xx fifi yy");
    expect(ligHit).not.toBeNull();
    expect("xx fifi yy".slice(ligHit!.origStart, ligHit!.origEnd)).toBe("fifi");
    expect(matchLineWithPlan(ligPlan, "xx fii yy")!.nfkcEnd - matchLineWithPlan(ligPlan, "xx fii yy")!.nfkcStart).toBe(2);

    // (e) Fullwidth digits １２ normalize to 12 in literal leaves; fullwidth ｜/（/． do NOT become operators!
    const fwDigits = compileGrepRegexPlan("１２");
    expect(matchLineWithPlan(fwDigits, "version 12 ready")).not.toBeNull();
    const fwDigitsInput = compileGrepRegexPlan("\\d{2}");
    expect(matchLineWithPlan(fwDigitsInput, "version １２ ready")).not.toBeNull();

    const fwPipe = compileGrepRegexPlan("A｜B");
    expect(fwPipe.branches).toHaveLength(1); // NOT split into 2 branches!
    expect(fwPipe.branches[0]!.re2Pattern).toBe("A\\|B");
    expect(matchLineWithPlan(fwPipe, "A|B")).not.toBeNull();
    expect(matchLineWithPlan(fwPipe, "A｜B")).not.toBeNull();
    expect(matchLineWithPlan(fwPipe, "only A")).toBeNull();

    const fwDot = compileGrepRegexPlan("a．b");
    expect(fwDot.branches[0]!.re2Pattern).toBe("a\\.b");
    expect(matchLineWithPlan(fwDot, "a.b")).not.toBeNull();
    expect(matchLineWithPlan(fwDot, "axb")).toBeNull();

    // (f) Surrogate pair / emoji: ^中.文$ matches 中😀文 with exact UTF-16 span [0, 4)
    const emojiPlan = compileGrepRegexPlan("^中.文$");
    const emojiHit = matchLineWithPlan(emojiPlan, "中😀文");
    expect(emojiHit).not.toBeNull();
    expect(emojiHit!.origStart).toBe(0);
    expect(emojiHit!.origEnd).toBe(4);
    expect("中😀文".slice(emojiHit!.origStart, emojiHit!.origEnd)).toBe("中😀文");

    // (g) Long combining-mark run stays fast (linear NFKC) and maps offsets back accurately
    const longCombining = `e${"\u0301\u0302".repeat(180)} TARGET_99`;
    const t0 = performance.now();
    const combPlan = compileGrepRegexPlan("TARGET_\\d{2}");
    const combHit = matchLineWithPlan(combPlan, longCombining);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(250);
    expect(combHit).not.toBeNull();
    expect(longCombining.slice(combHit!.origStart, combHit!.origEnd)).toBe("TARGET_99");

    // (h) Hangul Jamo + ligature exact offset mapping back to original line
    const jamoLine = "ﬁ \u1100\u1161 TARGET";
    const jamoNfkc = foldLineForNfkc(jamoLine);
    const idx = jamoNfkc.indexOf("TARGET");
    const mapped = mapNfkcSpanToOrig(jamoLine, idx, idx + 6);
    expect(jamoLine.slice(mapped.origStart, mapped.origEnd)).toBe("TARGET");

    // (i) RE2 ASCII \b semantics preserved
    const bPlan1 = compileGrepRegexPlan("\\b中文\\b");
    expect(matchLineWithPlan(bPlan1, "中文")).toBeNull();
    expect(matchLineWithPlan(bPlan1, "a中文b")).not.toBeNull();
    const bPlan2 = compileGrepRegexPlan("中文\\bAPI");
    expect(matchLineWithPlan(bPlan2, "中文API")).not.toBeNull();
  });

  it("7. Extracts AST-provable aliasTip literals cleanly and escapes regex literals safely", () => {
    const p1 = compileGrepRegexPlan("cc-connect.*(关掉|停用)");
    expect(extractProvableLiteralsForAliasTip(p1)).toEqual([
      "cc-connect",
      "关掉",
      "停用",
    ]);

    const p2 = compileGrepRegexPlan("老胡.*发版");
    expect(extractProvableLiteralsForAliasTip(p2)).toEqual(["老胡", "发版"]);

    // Wildcarded token MUST yield nothing for aliasTip
    const p3 = compileGrepRegexPlan("cc.conne?t");
    expect(extractProvableLiteralsForAliasTip(p3)).toEqual([]);

    // Mixed wildcarded token + clean literal yields ONLY the clean literal
    const p4 = compileGrepRegexPlan("停发.*cc.connect");
    expect(extractProvableLiteralsForAliasTip(p4)).toEqual(["停发"]);

    // Char-class suffixed identifier yields nothing
    const p5 = compileGrepRegexPlan("canvas-service-0015[0-5]");
    expect(extractProvableLiteralsForAliasTip(p5)).toEqual([]);

    // Escaping helper preserves readability while escaping every regex metacharacter
    expect(escapeRegexLiteral("cc-connect")).toBe("cc-connect");
    expect(escapeRegexLiteral("v0.10.4 (beta) [P0] a|b+c?")).toBe(
      "v0\\.10\\.4 \\(beta\\) \\[P0\\] a\\|b\\+c\\?",
    );
    const escapedPat = escapeRegexLiteral("foo.bar[0]+(a|b)");
    const roundTrip = compileGrepRegexPlan(escapedPat);
    expect(roundTrip.isAllPureLiteral).toBe(true);
    expect(matchLineWithPlan(roundTrip, "foo.bar[0]+(a|b)")).not.toBeNull();
    expect(matchLineWithPlan(roundTrip, "fooXbar0a")).toBeNull();
  });

  it("8. Prefilter bitmask eliminates non-matching branches and two-window slicing preserves head+tail within 160 code points", () => {
    const plan = compileGrepRegexPlan(
      "cc-connect.*(关掉|停用)|自动.{0,12}Done|billing-center",
    );
    expect(plan.branches[0]!.requiredLiterals).toEqual(["cc-connect"]);
    expect(plan.branches[0]!.requiredAnyOfGroups).toEqual([["停用", "关掉"]]);
    expect(plan.branches[1]!.requiredLiterals).toEqual(["done", "自动"]);
    expect(plan.branches[2]!.isPureLiteral).toBe(true);

    const f1 = foldTextForPrefilter("cc-connect 准备停用旧通道", false);
    expect(branchMaskForPrefilterText(plan, f1)).toBe(0b001);

    const f2 = foldTextForPrefilter("cc-connect 正常运行中", false);
    expect(branchMaskForPrefilterText(plan, f2)).toBe(0b000);

    const f3 = foldTextForPrefilter("billing-center 自动转 Done", false);
    expect(branchMaskForPrefilterText(plan, f3)).toBe(0b110);

    // Two-window long-span slicing keeps BOTH 'cc-connect' and '关闭' inside 160 code points
    const longLine = `前置说明：cc-connect 接入层调整${"中".repeat(200)}最终确认关闭旧入口，完毕`;
    const hit = matchLineWithPlan(
      compileGrepRegexPlan("cc-connect.*关闭"),
      longLine,
    );
    expect(hit).not.toBeNull();
    const sliced = sliceRegexMatchLine(longLine, hit!.origStart, hit!.origEnd, 160);
    expect(Array.from(sliced).length).toBeLessThanOrEqual(160);
    expect(sliced).toContain("cc-connect");
    expect(sliced).toContain("关闭");
    expect(sliced).toContain(" … ");
  });

  it("9. Sol R2 P1-2: Kirat Rai starter-starter NFKC composition maps exact UTF-16 spans and excerpts preserve matched text", () => {
    // Sol R2 exact repro: 100 pairs of U+16D67+U+16D67 -> 100 x U+16D68 (200 UTF-16 units in NFKC vs 400 in orig!)
    const kiratLine = `${"\u{16D67}\u{16D67}".repeat(100)}ab${"z".repeat(500)}`;
    const kiratNfkc = foldLineForNfkc(kiratLine);
    const abInNfkc = kiratNfkc.indexOf("ab");
    expect(abInNfkc).toBe(200);

    const mapped = mapNfkcSpanToOrig(kiratLine, abInNfkc, abInNfkc + 2);
    expect(mapped).toEqual({ origStart: 400, origEnd: 402 });
    expect(kiratLine.slice(mapped.origStart, mapped.origEnd)).toBe("ab");

    const regexHit = matchLineWithPlan(compileGrepRegexPlan("ab[z]"), kiratLine);
    expect(regexHit).not.toBeNull();
    expect(regexHit!.origStart).toBe(400);
    expect(regexHit!.origEnd).toBe(403);
    expect(kiratLine.slice(regexHit!.origStart, regexHit!.origEnd)).toBe("abz");

    const excerpt = sliceRegexMatchLine(
      kiratLine,
      regexHit!.origStart,
      regexHit!.origEnd,
      160,
    );
    expect(excerpt).toContain("abz");

    // 3-codepoint Kirat Rai composition chain: U+16D63 + U+16D67 + U+16D67 -> U+16D6A (6 UTF-16 units -> 2)
    const triKirat = "\u{16D63}\u{16D67}\u{16D67}TARGET";
    const triHit = matchLineWithPlan(compileGrepRegexPlan("TARGET"), triKirat);
    expect(triHit).not.toBeNull();
    expect(triHit!.origStart).toBe(6);
    expect(triHit!.origEnd).toBe(12);
    expect(triKirat.slice(triHit!.origStart, triHit!.origEnd)).toBe("TARGET");
  });

  it("10. Sol R2 P2-2: Empty, whitespace, and multiline regex errors uniformly provide single-line -F / --literal recovery hints", () => {
    const cases: Array<[string, string, string | null]> = [
      ["empty", "", null],
      ["whitespace", " \t ", null],
      ["multiline LF", "foo\nbar", "foo"],
      ["multiline CRLF", "alpha\r\nbeta", "alpha"],
      ["leading blank line", "  \nbar", "bar"],
    ];

    for (const [label, pat, expectedSample] of cases) {
      let thrown: unknown;
      try {
        compileGrepRegexPlan(pat);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, label).toBeInstanceOf(MindError);
      const err = thrown as MindError;
      expect(err.code, label).toBe("INVALID_INPUT");
      const tryHint = String(err.details?.try ?? "");
      expect(tryHint, `${label} must include -F`).toContain("-F");
      expect(tryHint, `${label} must include --literal`).toContain("--literal");
      expect(tryHint, `${label} must be single-line`).not.toMatch(/[\r\n]/);
      if (expectedSample) {
        expect(tryHint, `${label} sample`).toContain(expectedSample);
      }
    }

    // Sol R3 P2-1: Shell-safe POSIX single-quote escaping prevents $HOME / $(...) / backticks expansion
    const shellCases: Array<[string, string]> = [
      ["foo$HOME\nbar", "'foo$HOME'"],
      ["cmd$(id)\nbar", "'cmd$(id)'"],
      ["tick`id`\nbar", "'tick`id`'"],
      ["it's ok\nnext", "'it'\\''s ok'"],
    ];
    for (const [pat, expectedQuoted] of shellCases) {
      let thrown: unknown;
      try {
        validateGrepPatternInput(pat);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(MindError);
      const tryHint = String((thrown as MindError).details?.try ?? "");
      expect(tryHint).toContain(expectedQuoted);
      expect(tryHint).toContain("-F");
      expect(tryHint).not.toMatch(/[\r\n]/);
      expect(tryHint).not.toContain('"foo$HOME"');
    }
    expect(shellQuoteSingle("foo$HOME")).toBe("'foo$HOME'");
    expect(shellQuoteSingle("a'b")).toBe("'a'\\''b'");
  });

  it("11. Sol R3 P1-2: O(1)-heap boundary-streaming NFKC span mapper handles 2M-char lines with trailing/interior emoji in bounded heap and preserves exact Unicode offsets", async () => {
    // (a) Sol R3 exact repro: match at [0, 8) + 2,000,000 'x' + 1 trailing emoji
    const lineHead = `needle42${"x".repeat(2_000_000)}😀`;
    expect(needsSlowNfkcSpanMap(lineHead, 8)).toBe(false);
    const heapBeforeHead = process.memoryUsage().heapUsed;
    const mappedHead = mapNfkcSpanToOrig(lineHead, 0, 8);
    const heapDeltaHead = process.memoryUsage().heapUsed - heapBeforeHead;
    expect(mappedHead).toEqual({ origStart: 0, origEnd: 8 });
    expect(lineHead.slice(mappedHead.origStart, mappedHead.origEnd)).toBe("needle42");
    expect(heapDeltaHead).toBeLessThan(32 * 1024 * 1024);

    // (b) Match AFTER 2,000,000 'x' + 1 emoji (both sync & async streaming)
    const lineTail = `${"x".repeat(2_000_000)}😀needle42`;
    expect(needsSlowNfkcSpanMap(lineTail, 2_000_010)).toBe(true);
    const heapBeforeTail = process.memoryUsage().heapUsed;
    const mappedTail = mapNfkcSpanToOrig(lineTail, 2_000_002, 2_000_010);
    const mappedTailAsync = await mapNfkcSpanToOrigAsync(
      lineTail,
      2_000_002,
      2_000_010,
      async () => {},
    );
    const heapDeltaTail = process.memoryUsage().heapUsed - heapBeforeTail;
    expect(mappedTail).toEqual({ origStart: 2_000_002, origEnd: 2_000_010 });
    expect(mappedTailAsync).toEqual({ origStart: 2_000_002, origEnd: 2_000_010 });
    expect(lineTail.slice(mappedTail.origStart, mappedTail.origEnd)).toBe("needle42");
    expect(heapDeltaTail).toBeLessThan(32 * 1024 * 1024);

    // (c) Combining mark, Hangul Jamo, ligature+combining, Kirat Rai all remain exact
    expect(mapNfkcSpanToOrig("e\u0301ab", 1, 3)).toEqual({ origStart: 2, origEnd: 4 });
    expect(mapNfkcSpanToOrig("각ab", 1, 3)).toEqual({ origStart: 3, origEnd: 5 });
    expect(mapNfkcSpanToOrig("ﬁ\u0301ab", 0, 1)).toEqual({ origStart: 0, origEnd: 1 });
    expect(mapNfkcSpanToOrig("ﬁ\u0301ab", 1, 2)).toEqual({ origStart: 0, origEnd: 2 });
    expect(mapNfkcSpanToOrig("ﬁ\u0301ab", 2, 4)).toEqual({ origStart: 2, origEnd: 4 });
    const kiratLine = `${"\u{16D67}\u{16D67}".repeat(100)}ab${"z".repeat(500)}`;
    expect(mapNfkcSpanToOrig(kiratLine, 200, 202)).toEqual({ origStart: 400, origEnd: 402 });
    expect(
      await mapNfkcSpanToOrigAsync(kiratLine, 200, 202, async () => {}),
    ).toEqual({ origStart: 400, origEnd: 402 });
  });

  it("12. Sol R3 P2-2: foldWithOffsetMap preserves whole-string context-sensitive Greek final sigma lowercasing", () => {
    const res = foldWithOffsetMap("AΣ!", false);
    expect(res.folded).toBe("aς!");
    expect(res.startMap).toEqual([0, 1, 2]);
    expect(res.endMap).toEqual([1, 2, 3]);

    const nonFinal = foldWithOffsetMap("ΣΑ", false);
    expect(nonFinal.folded).toBe("σα");

    const mixed = foldWithOffsetMap("ﬁAΣ!İ", false);
    expect(mixed.folded).toBe("fiaς!i\u0307");
    expect(mixed.startMap).toEqual([0, 0, 1, 2, 3, 4, 4]);
    expect(mixed.endMap).toEqual([1, 1, 2, 3, 4, 5, 5]);
  });
});
