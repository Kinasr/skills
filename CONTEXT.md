# Kinasr Skills

Guardrail, review, and learning companion skills for AI coding agents, designed to run alongside external workflow suites.

## Language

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
