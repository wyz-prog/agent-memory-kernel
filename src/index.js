// 对外门面：宿主只需要 import 这一个文件。
//
// 这一层故意很薄——它不做适配、不做配置、不猜宿主的目录结构。
// 唯一要求是调用时传 stateDir：状态就是几个 JSON/JSONL 文件，落在你给的目录里。
//
//   import { addExperience, recallExperiences, buildExperienceBlock, refineExperiences }
//     from '@you/memory-kernel';
//
//   const stateDir = './data/bot-state';   // 你自己决定放哪
//   addExperience(stateDir, { scene: '被追问隐私', action: '不答，转话题', outcome: '对方没再问' });
//   const hits = recallExperiences(stateDir, '有人问我家住哪');
//   buildExperienceBlock(hits, { budgetChars: 800 });

export {
  EXPERIENCE_DEFAULTS,
  EXPERIENCE_LAYERS,
  IMPORTANCE_WEIGHTS,
  SEMANTIC_AUDIT_DEFAULTS,
  SOURCE_KINDS,
  SOURCE_TRUST_DEFAULT,
  SCOPE_GLOBAL,
  resolveExperienceConfig,
  normalizeLayer,
  normalizeSource,
  normalizeScope,
  loadExperiences,
  experienceForInject,
  loadCapacity,
  effectiveMaxItems,
  setCapacity,
  recordInjectStat,
  readInjectStats,
  recallExperiences,
  findDuplicateExperiences,
  buildExperienceBlock,
  lastBuildInfo,
  scoreImportance,
  auditGrounding,
  auditGroundingSemantic,
  addExperience,
  decayExperiences,
  removeExperience,
  listExperiences,
  refineExperiences,
  listRefineBackups,
  rollbackRefine,
  archiveItems,
  readArchive,
  promoteExperiences,
  mergeExperiences,
  readGcNotes,
  gcExperiences,
  maybeMetabolize,
  proposeRevise,
  applyRevise,
  markExperienceNoInject,
  metabolismSummary,
} from './experience-lib.js';

export { REVISE_TTL_MS } from './experience-metabolism.js';
export { tokenize as bm25Tokenize, rank as bm25Rank } from './experience-bm25.js';
export { SEMANTIC_DEFAULTS, semanticRecall, syncItemVectors, readVectorCache } from './experience-semantic.js';
export { setPolicy, detectViolation } from './policy.js';
export { cosine } from './embedder.js';
export { readUsage, recordUsage } from './experience-feedback.js';
export { memoryMetrics, healthOf, formatMetrics, recordRecall } from './experience-metrics.js';
export { recallNudge, detectCue, resolveRecallNudgeConfig } from './experience-recall-nudge.js';