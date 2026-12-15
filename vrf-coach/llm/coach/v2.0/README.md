# Contract 2.0, frozen (TA-5)

Byte-identical copies of the contract 2.0 `input.schema.json` and `output.schema.json` as they were before contract 2.1.
The 2.0 validator (`reference.validate`, vectors `vectors/contract-2.0.json`) and, from TA-5 phase 3, saved 2.0 reports
(TEAM_ASSESSMENT 5.8) read these. Never edit them: `tests/test_coach_freeze.py` pins every frozen 2.0 file by SHA-256.

The other frozen 2.0 files stay where they were: `examples/`, `eval/inputs/`, `eval/reference/`, `eval/cases.json`,
`vectors/contract-2.0.json` (TA-5 orchestrator ruling 1). Contract 2.1 is the live `input.schema.json` and
`output.schema.json` (TA-5 phase 3), `examples-2.1/` and `eval-2.1/`.
