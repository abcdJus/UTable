![UTable · University timetable planner](assets/utable.svg)

[한국어](README.md) · **English** · [Portfolio](https://minseupkimportfolio.netlify.app/#project-utable) · [Tests](https://github.com/abcdJus/UTable/actions/workflows/ci.yml)

# UTable

Can you take a 10 a.m. tutorial if your Monday lecture ends at 10? UTable finds combinations of course sections that fit together within a term. Compare the results by days on campus, first and last class times, or gaps between classes.

**[Open UTable](https://utable.netlify.app/)** · [Run and deploy](docs/setup.md) · [Scheduler](frontend/static/js/scheduler.js) · [Examples and tests](tests/scheduler.test.cjs)

## Why only one combination works

The fictional course `DEMO101` has one lecture and two tutorials on Mondays in the fall. Choose one lecture and one tutorial.

| Section | Time | Result |
| --- | --- | --- |
| LEC01 | 09:00–10:00 | Required lecture |
| TUT01 | 09:30–10:30 | Overlaps the lecture by 30 minutes |
| TUT02 | 10:00–11:00 | Starts exactly when the lecture ends |

**LEC01 + TUT02** is the only valid combination. Meetings at the same time in different terms do not conflict. Check travel time between rooms and actual enrolment availability separately.

## Try the planner

Open the [live planner](https://utable.netlify.app/) or [run it locally](docs/setup.md#local-run). Choose **UofT → Load Sample Data → Generate Timetables** in an empty guest session. Loading the sample replaces the current course list.

- Use **Sort by** to compare fewer days on campus, earlier finishes, later starts or shorter gaps.
- Browse alternatives with **Prev** and **Next**. Switch terms when your courses span multiple terms.
- University of Toronto lookup depends on the university’s timetable and academic calendar services. McMaster course search is not connected yet.

## From Timetable-Generator to UTable

UTable grew out of the team project **Timetable-Generator**, which combined sections and compared gaps and days on campus. UTable computes fall, winter and summer schedules independently and adds course lookup and separate course lists for each school.

| Design choice | Implementation |
| --- | --- |
| Section selection | The JavaScript scheduler runs in the browser and picks one section per activity type for each course. It skips any candidate that overlaps an earlier choice. |
| Course lookup | The [Flask backend](backend/app.py) converts course information into a common format for terms, weekdays and times. |
| Storage | [Guest courses](frontend/static/js/storage.js) stay in the browser. Signed-in course lists are stored by school in PostgreSQL. Signing in does not automatically import the guest list. |

With many sections and few conflicts, the number of combinations can grow quickly. Pagination limits what appears on screen, but the browser still computes every valid combination for a term before sorting.

## Run the scheduler on its own

Use Node.js 20 or later. From the repository root, run the following command to try the synthetic cases without connecting to a university service or database.

```sh
node --test tests/scheduler.test.cjs
```
