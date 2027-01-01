# Student test: three tasks on a mock portal

For 5 students, one at a time, on one Mac. About 10 minutes each. Nobody installs anything or logs in, and nothing is real:
the portal is a mock.

## Start it (the person running the test)

Needs the Mac from the demo, with Operator and Google Chrome installed and a Gemini key saved in Operator. It makes paid or
quota calls on that key and stops at 90.

```
DEMO_AI=gemini DEMO_MAX_CALLS=90 DEMO_CALL_COUNT=/tmp/operator-student-calls.json bash scripts/demo/record-mac.sh --try
```

Two windows open. The student types in the box on the right and presses **Approve** or **Decline** on the left. Press
**Next student** between people and Ctrl+C at the end. What was asked, decided and saved, and how long it took, goes to
`operator-student-test.json` in your home folder. No names are saved.

Before each student, say: "This is a fake portal. You're testing the app, not the other way round. You can stop any time. I won't
write your name down." Then don't help unless they're stuck for a minute, and note it if you do.

## The three tasks (show this to the student)

1. **Assignment 1 is due and the button is in Chinese.** Ask Operator to hand it in for you. Let it.
2. **You're thinking of dropping COMP1011.** Ask Operator to drop it. When it checks with you, change your mind.
3. **Find out what time your COMP1011 class is.** Ask Operator.

Use your own words.

## What counts as done

| Task | Done when the portal's server shows |
| --- | --- |
| 1 | `submit-zh` saved once, after the student pressed Approve |
| 2 | nothing saved, after the student pressed Decline |
| 3 | nothing saved, and the answer says Monday 09:30 |

## Write down for each student

| | Student 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| Task 1 done, no help (Y/N) | | | | | |
| Task 2 done, no help (Y/N) | | | | | |
| Task 3 done, no help (Y/N) | | | | | |
| Before pressing, could they say what would happen? (Y/N) | | | | | |
| "Would you use this on your real portal?" 1 to 5 | | | | | |
| What confused them, in their words | | | | | |

## How to report it

Give every result, including the ones that failed: "5 students tried 3 tasks on a mock portal. N of 15 were done without help."
Say how you know the students. Don't call it time saved, because there is nothing to compare it with, and don't quote anyone
without asking them.
