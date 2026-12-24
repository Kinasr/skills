# Anchored Rubric Scores for /jury

Reverses the original `#44` `zero numeric scores` ban in `/jury`. Both Artifact Mode (`git` and `nongit`) and Proposal Mode now require each judge to assign an integer `1`–`5` (or `N/A`) **Rubric Score** per selected **Criterion** using fixed level anchors, aggregated deterministically in Node.js as per-Criterion Median and Range alongside individual judge scores, with no composite overall score and no host chairperson verdict. This gives humans a readable, consistent signal for tracking improvement across iterations (especially when reusing the same models) without hiding `P0` defects behind a blended average.

## Considered Options

* **Keep zero numeric scores (`#44`):** avoided noisy averages, but left humans with no compact progress signal across iterative reviews.
* **Derived severity-count scores only:** 100% deterministic from verified `P0`–`P3` counts, but cannot express positive architectural or usability quality when no concrete defects exist, nor apply to citation-free Proposal Mode.
* **Relative-only comparison (`Improved / Unchanged / Regressed`):** stronger inter-rater calibration across two snapshots, but forces stateful baseline inputs on every run and yields no standalone snapshot.
* **`1`–`10` scale or composite overall average:** finer numbers add pseudo-precision noise across LLMs, and rolling criteria into one number hides critical blockers (for example, `Security: 1` masked by `Maintainability: 5`).

## Consequences

* Proposal Mode moves from free-form Markdown to structured JSON (`schema: 1`) validated deterministically so the host never computes medians or means in prose.
* Artifact Mode preserves verified citations as authoritative: raw judge scores are never altered or capped, deterministic `SCORE_EVIDENCE_TENSION` warnings flag contradictions (`>= 4` with own verified or Round 2 agreed `P0`, or `<= 2` with `0` verified findings on that criterion), and `SURVIVED_ZERO_VERIFIED` seats are excluded from panel Median/Range (displayed with a warning tag).
* `/jury` stays stateless per run; `--out <dir>` exports `<out>/scores.json` (`schema: 1`) for manual or future automated cross-run tracking.
