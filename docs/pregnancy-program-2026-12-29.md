# Pregnancy home plan: rules and sources (2026-12-29)

One gentle 3-day plan for all three trimesters (`DAYS_FEMALE_PRENATAL`), with per-trimester tips in `NOTES.female_prenatal`. Postpartum is not covered.

**Not reviewed by a clinician.** An obstetrician or a women's health physiotherapist should read the moves, the check and the warning card, in both languages, before this goes live.

| rule in the plan | source |
|---|---|
| About 150 minutes of moderate activity a week, built up slowly; able to talk throughout | [NHS](https://www.nhs.uk/pregnancy/keeping-well/exercise/), [UCSF Health](https://www.ucsfhealth.org/education/exercise-during-pregnancy) |
| Nothing lying flat on the back. Sources start this between the end of month 3 and about week 18; the plan leaves it out from day one | [March of Dimes](https://www.marchofdimes.org/find-support/topics/pregnancy/exercise-during-pregnancy), [UCSF Health](https://www.ucsfhealth.org/education/exercise-during-pregnancy), [POGP booklet](https://bradfordhospitals.nhs.uk/wp-content/uploads/2024/12/POGP-fit-for-pregnancy.pdf) |
| No jumping, overheating or exercising to exhaustion | [UCSF Health](https://www.ucsfhealth.org/education/exercise-during-pregnancy) |
| Pelvic floor holds of up to 10 s, breathing throughout | [POGP booklet](https://bradfordhospitals.nhs.uk/wp-content/uploads/2024/12/POGP-fit-for-pregnancy.pdf) |
| Warning signs on the Plan screen | [March of Dimes](https://www.marchofdimes.org/find-support/topics/pregnancy/exercise-during-pregnancy), [UCSF Health](https://www.ucsfhealth.org/education/exercise-during-pregnancy) |
| Conditions listed in the check | [March of Dimes](https://www.marchofdimes.org/find-support/topics/pregnancy/exercise-during-pregnancy), [Meah et al., BJSM 2020](https://bjsm.bmj.com/content/54/23/1395) |

The choice of moves, sets and reps is ours, not taken from a published protocol. The check is deliberately cautious: it lists some conditions (twins, high blood pressure) where newer evidence supports exercise, because the answer is still "ask first".

## Privacy

That someone is pregnant is health data. The choice is stored only on the device (`gym_prenatal`, `LOCAL_ONLY` in `sync.js`), so it has to be turned on per device and is cleared on sign-out. Ticks and completed days still sync, under neutral ids (`fh_1`, `fh1_a`). They are not labelled in the admin workout log on purpose. Neutral ids are not anonymous: someone with this code can map them back.
