# Kinasr Skills

Cross-model review, debate, delivery, and quantitative optimization skills for coding agents.

## Language

**Criterion**:
A qualitative evaluation axis selected for a `/jury` run (such as `Security`, `Usability`, or `Architecture`) against which judges assign **Rubric Scores** and tag **Findings**.
_Avoid_: Metric, Dimension

**Metric**:
An objective numeric measurement emitted by an automated command in `/hill-climb` (`METRIC=<number>`) to drive quantitative optimization loops.
_Avoid_: Criterion, Score

**Rubric Score**:
An integer `1`–`5` (or `N/A`) assessment assigned by a `/jury` judge to a **Criterion** using fixed level anchors, reported per judge alongside panel Median and Range without a composite overall score.
_Avoid_: Grade, Rating, Overall Score

**Finding**:
A substantiated defect reported by a `/jury` judge with severity `P0`–`P3` (and a deterministically verified citation in Artifact Mode), tagged with its **Criterion** (or `other`).
_Avoid_: Recommendation, Suggestion

**Recommendation**:
An open-ended improvement suggestion surfaced by a `/jury` judge for human review, kept separate from **Findings** (never treated as a defect or assigned `P0`–`P3`) and optionally peer-scored `1`–`5` for value in Round 2.
_Avoid_: Finding, Issue
