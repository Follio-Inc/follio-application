/**
 * Recent change analysis — types (PLATFORM_TODO: Drift intelligence, step 1).
 *
 * Client-safe: types only, no `node:` and no scanner. `platform/ui` imports
 * this and never `change-analysis.ts`, which spawns git.
 *
 * ## What this step is, and is not
 *
 * It answers one question deterministically: *the latest commit touched these
 * files — which mapped features own them, and what does the Platform already
 * know covers those features?*
 *
 * It **recommends nothing**. No suggested tests, no scores, no AI, no
 * filename heuristics. Every association comes from the existing coverage map;
 * a file the map does not claim is reported as unmapped rather than guessed at.
 * The sponsor's wider test-intelligence direction builds on this, but none of
 * it is here.
 */

/**
 * What the commit did to a path, as git reported it.
 *
 * Mirrors `git show --name-status` codes rather than inventing a vocabulary:
 * `A`, `M`, `D`, `R<score>`, `C<score>`, `T`. Anything else arrives as
 * `other` with the raw code kept in `code`, so an unexpected status is visible
 * instead of silently becoming "modified".
 */
export type ChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'type-changed'
  | 'other';

/** One path the commit touched. */
export type ChangedFile = {
  /** Repo-relative path after the change. For a delete, the path removed. */
  path: string;
  status: ChangeStatus;
  /** Git's raw status code, e.g. `M` or `R100`. Kept for an unexpected code. */
  code: string;
  /** The path before a rename or copy. Null otherwise. */
  previousPath: string | null;
};

/** A Live QA pathway a feature declares, resolved against the catalog. */
export type AffectedPathway = {
  id: string;
  /** Catalog title, or null when the catalog does not define this id. */
  title: string | null;
  /** Spec path relative to the Live QA root, or null when unknown. */
  spec: string | null;
};

/**
 * How the analysis arrived at a feature.
 *
 * `direct` means a path the commit touched sits inside one of the feature's
 * declared `codeLocations` — the original, purely path-based attribution.
 * `transitive` means no changed path did, but the module graph reaches code
 * the feature owns by following imports backwards from a changed file.
 */
export type ImpactKind = 'direct' | 'transitive';

/**
 * One reverse-dependency chain, as evidence for an indirect impact.
 *
 * Read it as "this changed file is imported by the next module, which is
 * imported by the next" — `modules[0]` is the changed file and the last entry
 * is the module the feature owns.
 *
 * ## Module-level, deliberately
 *
 * An edge here means *this module imports that one*, and nothing finer. The
 * graph knows which exports an importer asks for, but a chain does **not**
 * claim the changed symbol is the one that flows along it: a module that
 * changed one of its ten exports still reports every importer. The chain is
 * therefore an over-approximation — a reason to look, not proof of breakage —
 * and a re-export barrel widens it further, because everything importing the
 * barrel is reached whether or not it uses the changed name.
 */
export type ImpactChain = {
  /** The changed file this chain starts from. */
  from: string;
  /** Module paths, `from` first and the reached module last. */
  modules: string[];
  /** Import edges walked. 1 means a direct importer of the changed file. */
  hops: number;
};

/** Why a changed file yielded no reverse-dependency answer. */
export type UnresolvedReason =
  /** Gone at HEAD, so the graph holds no importers to walk back from. */
  | 'deleted'
  /** Not a `.ts`/`.tsx` file under `SOURCE_ROOTS`, so the graph never saw it. */
  | 'outside-source-roots'
  /** Eligible on paper, but absent from the graph — a `.d.ts`, or unparsed. */
  | 'not-in-graph';

/**
 * A changed file the transitive pass could not account for.
 *
 * Reported rather than dropped: an analysis that silently skipped these would
 * present partial impact as complete. Each one is a place the answer below is
 * known to be incomplete.
 */
export type UnresolvedChange = {
  path: string;
  reason: UnresolvedReason;
  /** One sentence naming what could not be determined, and why. */
  detail: string;
};

/**
 * A coverage-map feature the commit touched, with coverage the Platform
 * already records for it.
 *
 * `unitTests` and `pathways` are the feature's own declarations, passed
 * through. Nothing here searches the repository for "related" tests.
 */
export type AffectedFeature = {
  id: string;
  name: string;
  category: string;
  /** The feature's `status` from the map, e.g. `shipped`. */
  featureStatus: string;
  /** Which of this commit's paths matched this feature, sorted. */
  matchedPaths: string[];
  /** The feature's declared `codeLocations` that did the matching, sorted. */
  matchedLocations: string[];
  /** `unitTests` from the map, unchanged. */
  unitTests: string[];
  /** `pathways` from the map, resolved against the Live QA catalog. */
  pathways: AffectedPathway[];
  /** The feature's `lab`, when it declares one. Secondary context only. */
  labId: string | null;
  /** How this feature was reached. `direct` keeps the original behaviour. */
  impact: ImpactKind;
  /**
   * Modules this feature owns that the graph reached from a changed file,
   * sorted. Always empty for a `direct` feature: a feature a changed path
   * matched is reported as direct and never also as transitive.
   */
  impactedModules: string[];
  /**
   * One shortest chain per entry in `impactedModules`, in the same order.
   * Empty for a `direct` feature.
   */
  chains: ImpactChain[];
};

/** The commit that was analysed. */
export type AnalyzedCommit = {
  /** Full 40-character sha. */
  sha: string;
  /** Abbreviated sha, as git abbreviated it. */
  shortSha: string;
  /** Commit subject line. */
  subject: string;
  /** False when HEAD is the repository's first commit. */
  hasParent: boolean;
};

/** Counts for the panel's header. Every one is derived, never asserted. */
export type ChangeAnalysisSummary = {
  changedFiles: number;
  affectedFeatures: number;
  unmappedFiles: number;
  /** Affected features whose `unitTests` list is empty. */
  featuresWithoutTests: number;
  /** Affected features whose `pathways` list is empty. */
  featuresWithoutPathways: number;
  /** Features reached only through the module graph, never by path prefix. */
  transitiveFeatures: number;
  /** Modules reached by reverse dependency, excluding the changed files. */
  transitiveModules: number;
  /** Changed files the transitive pass could not account for. */
  unresolvedFiles: number;
};

/** Why an analysis could not be produced. */
export type ChangeAnalysisError =
  | 'git-unavailable'
  | 'not-a-repository'
  | 'no-commits'
  | 'read-failed';

/** The whole result. `commit` is null exactly when `error` is set. */
export type ChangeAnalysis = {
  commit: AnalyzedCommit | null;
  files: ChangedFile[];
  /**
   * Features a changed path matched by `codeLocations`, sorted by id.
   *
   * Unchanged from before the transitive pass existed, deliberately: a caller
   * that only wants path-based attribution keeps reading this and sees exactly
   * what it saw before. Indirect impact is a separate list.
   */
  features: AffectedFeature[];
  /**
   * Features no changed path matched, reached by walking imports backwards
   * from the changed files. Disjoint from `features` — a feature that is
   * directly affected never appears here as well.
   */
  transitiveFeatures: AffectedFeature[];
  /** Changed paths no feature claims, sorted. Reported, never guessed at. */
  unmapped: string[];
  /**
   * Changed files the transitive pass could not follow, each with a reason.
   * Present so the analysis states where it is incomplete instead of letting
   * an empty result read as "nothing else is affected".
   */
  unresolved: UnresolvedChange[];
  /**
   * Every `unitTests` entry named by a direct or transitive feature,
   * deduplicated and sorted. The union a caller would otherwise rebuild.
   */
  unitTests: string[];
  /** Every pathway named by a direct or transitive feature, deduplicated by id. */
  pathways: AffectedPathway[];
  summary: ChangeAnalysisSummary;
  error: ChangeAnalysisError | null;
  /** One sentence an operator can act on. Always present. */
  detail: string;
};
