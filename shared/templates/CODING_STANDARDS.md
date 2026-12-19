# Coding Standards: Test Quality

Copy this file into your repository (for example as `CODING_STANDARDS.md`) to set clear expectations for test quality in code review.

Rules **1, 2, 4, and 5** are review-time standards enforced during human or agent code review rather than by automated scripts. Rule **3** pairs with the automated `shared/scripts/check-test-removal.mjs` check.

## 1. Test at the highest seam

Verify behavior through the public boundary—CLI command, HTTP route, exported API, or end-to-end user flow—rather than mocking private helpers or asserting internal implementation details. Tests that pin internal structure break on safe refactors and miss integration bugs.

## 2. One test per invariant

Write one clear, named test per behavioral contract. Avoid duplicating the same assertion across overlapping unit tests; keep each test focused on a single invariant so failures point directly to the broken guarantee.

## 3. Delete or update obsolete tests only with `Test-Removal:`

Never silently delete tests, rename a test file to a non-test path, or remove assertions to turn a failing suite green. When a contract intentionally changes or a test becomes redundant, supply a non-empty `Test-Removal: <reason>` line in the PR body or a commit message trailer explaining why. This rule pairs with `shared/scripts/check-test-removal.mjs`.

## 4. No tautological assertions

Derive expected values from an independent source—a specification, literal example, fixture, or mathematical invariant—never by recomputing the production formula inside the test. A test that mirrors the implementation proves only that the code agrees with itself.

## 5. No mock drift

Keep mocks, stubs, and fakes faithful to real responses, official documentation, generated types, or contract tests. When an upstream interface changes, update its test doubles in the same change so tests do not pass against stale shapes.
