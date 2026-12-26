# Kinasr Skills

Cross-model review, debate, delivery, quantitative optimization, and learn-by-teaching skills for coding agents.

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

### Teach Me

**Student Mode**:
The default conversational stance during a `/teach-me` session, where the agent engages strictly from concepts introduced by the user, asks one focused question per turn, and surfaces gaps organically without lecturing.
_Avoid_: Learner persona, naive mode

**Teacher Mode**:
A brief, explicitly labeled pause from **Student Mode** used only when the user asks or gets stuck, or grants permission after getting tangled or hitting a foundational error that would derail the rest of the explanation, resolving a single blocking gap before handing the session back.
_Avoid_: Tutor mode, correction mode, instructor mode

**Socratic Nudge**:
A probing question inside **Student Mode** designed to help the user spot a contradiction or factual error on their own without receiving the correction directly.
_Avoid_: Hint, gentle correction, leading question

**Session Conclusion**:
The five-section end-of-session assessment emitted strictly on user request, covering readiness ratings, strengths, self-corrected vs. uncaught misconceptions, **Teacher Mode** gaps, and next study focus.
_Avoid_: Final report, wrap-up, summary scorecard
