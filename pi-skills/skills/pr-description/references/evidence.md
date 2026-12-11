# Select evidence by behavior

Suggest evidence from the actual diff. Start with existing evidence. The creator can change the selection. This is not a mandatory checklist.

| Change | Useful before/after evidence | Reviewer check |
| --- | --- | --- |
| CLI or pipeline failure | Exit status, structured outcome, retained partial output | Run the real entry point with a local failure fixture. Assert the exit status and outcome. |
| Scientific or geospatial output | Same input, units, CRS, grid, nodata mask, value differences | Compare a small identified fixture against the relevant reference with stated tolerances. |
| Performance | Same input, environment, warm-up, repeated measurements | Run a bounded benchmark. Report variability and resource use. Do not infer speed from code size. |
| Database or schema | Schema and query results on a disposable database | Apply the migration to local fixture data. Check constraints and compatibility. Test rollback only if supported. |
| API or contract | Same request, status, response fields, and error case | Call a local service with synthetic data. Assert the changed response and unchanged contract. |
| UI | Same viewport, route, state, and data | Reproduce the interaction. Show paired screenshots and an accessibility or error-state check when relevant. |
| Infrastructure | Relevant before/after plan, resource or policy differences | Validate offline where possible. Use an inspected plan only with approved account access and known costs. Never apply as verification. |
| Refactor | Stable outputs or contracts across both revisions | Run a differential check with representative and boundary inputs. Explain intended differences. |
| Documentation | Old and new user procedure | Follow the documented steps in a disposable environment. Check links and generated output. |

## Example risk levels

- **Low risk:** For a copy or link fix, describe the correction. Use an existing link or docs check if useful. Do not create a new harness.
- **Normal:** For a CLI change, select one fixture at the real entry point. Assert the exit status and the result the caller depends on.
- **High risk:** For tile pruning, ask how many tiles were removed and whether any required coverage disappeared. Check the final set, not just each candidate in isolation. Use a fixture where two overlapping bridge tiles can each be removed alone, but removing both creates a gap. The check must reject the joint removal even if overlap decreases. Use the actual field or pixel coverage rule and state the tolerance when relevant.

## A useful proof chain

Connect these four items:

1. Claim: the command reports failed required work.
2. Before: the base revision returns zero for the identified failure fixture.
3. After: the head returns a nonzero status and records the failed item.
4. Check: a reviewer runs the fixture and asserts both outcomes.

Do not invent a baseline result if the base was not run. Label a source-inspected comparison as such. Explain why a baseline run is unavailable.

## A bounded script pattern

This standalone example shows a failure assertion without external services. It does not verify a real PR. Replace it with the inspected entry point and fixture for that PR.

Run from any directory with Bash and Python 3 available. It starts a subprocess and does not write files or use the network.

```bash
bash <<'BASH'
set -euo pipefail
status=0
python3 - <<'PY' || status=$?
import sys
sys.exit(2)
PY
if [ "$status" -ne 2 ]; then
  printf 'FAIL: expected exit 2, got %s\n' "$status" >&2
  exit 1
fi
printf 'PASS: observed expected exit 2\n'
BASH
```

Expected: the block returns zero and prints `PASS: observed expected exit 2`. Any unexpected child status makes verification fail.

A real check must also assert the relevant product behavior, such as a saved structured status or preserved partial output. Do not copy this demonstration into a PR as evidence.

## Writing reference

ASD-STE100 Issue 9, sections 5 and 6, specifies the procedural and descriptive sentence limits. Full conformity requires the applicable writing rules and dictionary, not sentence length alone.

- https://www.asd-ste100.org/assets/files/ASD-STE100_ISSUE9.pdf
