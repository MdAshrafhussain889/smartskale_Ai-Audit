---
title: "Judging and Scoring - How It Works"
tags: [interview-bot, judging, scoring, groq, report]
created: 2026-09-07
status: reference
verified: 2026-09-07
updated_at: 2026-09-07
aliases: ["judging", "scoring how it works"]
---

# Judging and Scoring — How It Works

> [!note] What this note is
> How the InterviewBot scores answers today.
> Read top to bottom. Each step has a picture.

> [!example] One example used everywhere
> - Candidate: **Priya**, Role: **Backend Developer**
> - Q1 (normal): "What is REST?"
> - Priya answers: "REST uses HTTP methods like GET and POST. Server keeps no session. Each request has what it needs."
> - Q2 (coding): "Reverse a string in Python."
> - Priya submits: `def reverse(s): return s[::-1]`

## 1. Overview

```mermaid
flowchart LR
    A["Priya answers"] --> B{"Rubric"}
    B -->|Normal Q| C["Groq judges answer"]
    B -->|Coding Q| D["Judge0 runs tests"]
    D --> E["Groq judges code + tests"]
    C --> F["Score saved per question"]
    E --> F
    F --> G["Final score + Hire label"]
    G --> H["PDF reports"]
```

1. Priya answers one question at a time.
2. System picks a score sheet (rubric).
3. Coding answers run against tests first.
4. Groq AI reads the answer and gives scores.
5. Each score is saved.
6. At the end, scores combine into one final score.
7. Two PDFs are made: one for recruiter, one for candidate.

Details for APIs: [[backend-endpoints-docs#Interviews|answers API]].

## 2. Answer is saved first

- Normal: Priya's text is saved to `session_questions.answer`.
- Coding: Priya's code is saved the same way.
- Judging starts in the background. Priya moves on without waiting.

> [!note] Simple way to remember
> Save is instant. Judging happens behind the scenes.

## 3. Normal question flow

```mermaid
sequenceDiagram
    participant P as ["Priya"]
    participant A as ["API saves answer"]
    participant R as ["Rubric picked"]
    participant G as ["Groq grades"]
    participant S as ["Score saved"]
    P->>A: answers "What is REST?"
    A->>R: pick normal rubric
    R->>G: send question + answer + rubric
    G->>S: return scores as JSON
```

Rubric for normal questions (`app/judge/rubric.py:30`):

| What is checked | Weight | Means for Priya |
|---|---|---|
| Technical Accuracy | 40% | Is the REST answer correct? |
| Completeness | 25% | Did she cover main points? |
| Communication Clarity | 20% | Is it clear and ordered? |
| Depth and Insight | 15% | Did she go beyond basics? |

Weights add to 100%. Frontend and ML roles use slightly different weights. Code: `get_rubric(role)`.

What Groq gets:

- Question, Priya's answer, rubric list, scoring guide (90-100 Exceptional down to 0-29 Poor).
- System rule: return ONLY valid JSON.
- Model: `openai/gpt-oss-20b`, stability setting `temperature=0.2`, 45 second limit, retries 3 times on network issues.

What Groq returns:

- A score 0-100 for each of the 4 items.
- `overall_reasoning`: 2-4 plain sentences.
- `strengths` list and `improvements` list.

Score math (we recompute, we do not trust Groq total):

```text
Example: 80 x 0.40 + 70 x 0.25 + 85 x 0.20 + 60 x 0.15 = 75.5
```

Q1 score for Priya: **75.5**.

## 4. Coding question flow

```mermaid
sequenceDiagram
    participant P as ["Priya"]
    participant J as ["Judge0 runs tests"]
    participant G as ["Groq grades code"]
    participant S as ["Score saved"]
    P->>J: submits reverse function
    J->>G: 3 of 3 tests passed
    G->>S: return scores as JSON
```

Step 1 — run tests (`app/services/code_execution.py:218`):

| Test input | Expected | Priya result |
|---|---|---|
| "hello" | "olleh" | pass |
| "" | "" | pass |
| "a" | "a" | pass |

Result: **3/3 passed**. Saved as `test_outputs`.

Step 2 — Groq grades code (`app/judge/judge.py:156`):

Rubric for coding (`app/judge/rubric.py:61`):

| What is checked | Weight | Means for Priya |
|---|---|---|
| Correctness | 40% | Did tests pass? |
| Time Complexity | 25% | Is it fast enough? What is Big-O? |
| Space Complexity | 15% | Extra memory used? |
| Code Quality | 20% | Readable? Good names? |

Groq sees: question + code + test results (3/3) + this rubric. Same model and settings as normal.

Q2 score for Priya: **90.0**.

> [!warning] If Groq fails
> Coding falls back to tests: 3/3 = 100, 2/3 = 66.7.
> Normal questions have no fallback. Failed judgment is skipped, not zero.

## 5. Final score

```mermaid
flowchart TD
    Q1["Q1 normal = 75.5"] --> M["Blend 30 percent + 70 percent"]
    Q2["Q2 coding = 90.0"] --> M
    M --> F["Final = 85.65"]
    F --> L["Strong Hire"]
```

Math (`app/judge/final_score.py:104`):

```text
final = 0.30 x 75.5 + 0.70 x 90.0 = 85.65
```

Rules:

- Default weights: general 30, coding 70.
- If only one type exists, that type alone is the final.
- Fast + correct normal answers get a small bonus (up to x1.15). Slow or wrong answers get x1.00. Coding gets no time bonus. Bonus never punishes.
- Hire label: 85+ Strong Hire, 70+ Hire, 50+ Maybe, else No Hire.
- Priya 85.65 = **Strong Hire**.
- Proctoring issues can lower the final before the report.

Also saved: per-question scores, top 4 strengths, top 4 improvements.

## 6. Reports

| Report | Made by | Shows | Hides |
|---|---|---|---|
| Recruiter | `generate_session_report_pdf:577` | All Q and A, scores, strengths, Hire label, proctoring timeline | nothing |
| Candidate | `generate_candidate_report_pdf:734` | Q and A, scores, feedback text | Hire label |

Order inside PDF:

1. Candidate info
2. Skills table (1-5 stars)
3. Strengths and improvements
4. Each question with `Score: X/100` + reason
5. Final verdict (recruiter only)

Downloads:

- Recruiter: `GET /sessions/{id}/report`
- Candidate: `GET /sessions/{id}/my-report`, also sent by email

## 7. Where to look in code

- Score sheets: `app/judge/rubric.py`
- Groq grading: `app/judge/judge.py`, `app/services/llm_client.py:129`, `app/services/llm_prompts.py:53`
- Settings: `app/core/config.py:43`, retry `app/core/retry.py:38`
- Live flow: `app/services/interview_judging.py:203`, `app/services/interview_service.py:802`, `:412`
- Test runner: `app/services/code_execution.py:218`
- Final math: `app/judge/final_score.py`
- PDFs: `app/services/report_service.py:577`, `:734`

## 8. Plain words

- **Rubric:** score sheet. What to check + weights.
- **Groq:** service that runs the grading AI. Model: `openai/gpt-oss-20b`.
- **Judge0:** service that runs code against tests.
- **weighted_total:** 0-100 score for one question.
- **final_score:** 0-100 for the whole interview.
- **judgment:** saved JSON per question with scores + reasons.
