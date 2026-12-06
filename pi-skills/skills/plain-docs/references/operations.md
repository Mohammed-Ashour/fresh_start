# Procedures, READMEs, and incidents

## Write a procedure someone can follow

- List prerequisites that affect whether it works: version, environment, access, or inputs.
- Check commands, flags, paths, and UI labels against the implementation or spec. Say where to run each command and what to substitute. Mark unrun commands as untested. Keep missing commands out of copyable blocks.
- Separate required actions from optional ones. Show a checkpoint when it tells the reader to continue, retry, stop, or choose another path.
- End with a check that distinguishes success from a command merely exiting. In a tutorial, guide the learner along one path and show what the first meaningful result looks like.

## Start a README

1. **What it does.** Name the project, what it does, and who needs it.
2. **Quick start.** Give the shortest supported path from prerequisites to a first result, with a way to check it. Test the path if you can and label untested commands.
3. **Where to go next.** Link longer guides, reference docs, or a support channel when they exist. State status or version limits if they affect adoption.

## Write a runbook for someone on call

Use the exact alert name or symptom as the title. Record the last confirmed test date, or say "not tested" if it has not been tested. If test history is unknown, say so.

1. **Confirm.** Show what outcome confirms the problem and what to do if the check doesn't match.
2. **Recover.** Put risks and stop conditions before the affected action. Separate reversible steps from disruptive ones.
3. **Verify.** Name an observable recovery signal. Check downstream effects when a healthy component alone doesn't prove recovery.
4. **Escalate.** Give the confirmed threshold and destination, and say what evidence to collect. Mark missing thresholds or contacts with `[confirm: ...]`. Don't let a placeholder look like an instruction.

## Report an incident after the fact

Lead with what happened, confirmed impact, and current status. Separate mitigation from a lasting fix. Use one timezone in the timeline and distinguish timestamps from estimates. Don't calculate a duration from uncertain endpoints. Separate confirmed triggers and contributing conditions from hypotheses. Describe systems and decisions without assigning blame. Record follow-up owners and dates only when agreed.
