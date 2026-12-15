-- Input views over one `vrfkit export` directory plus the reference CSVs.
-- The host replaces {export_dir} and {ref_dir} (absolute paths, forward slashes) before running.
-- See docs/PIPELINE_SPEC.md for the contract.

CREATE OR REPLACE VIEW fields AS
SELECT * FROM read_parquet('{export_dir}/fields.parquet', file_row_number = true);

CREATE OR REPLACE VIEW events AS
SELECT * FROM read_parquet('{export_dir}/events.parquet');

CREATE OR REPLACE VIEW actors AS
SELECT * FROM read_parquet('{export_dir}/actors.parquet');

CREATE OR REPLACE VIEW net_guids AS
SELECT * FROM read_parquet('{export_dir}/net_guids.parquet');

CREATE OR REPLACE VIEW movement AS
SELECT * FROM read_parquet('{export_dir}/movement.parquet');

CREATE OR REPLACE TABLE manifest AS
SELECT replay_build, duration_ms, timestamp_ticks, friendly_name, platform,
       level_names_and_times, players, game_specific_data
FROM read_json_auto('{export_dir}/manifest.json', maximum_object_size = 268435456);

CREATE OR REPLACE TABLE ref_agents AS
SELECT * FROM read_csv('{ref_dir}/agents.csv', header = true, all_varchar = true);

CREATE OR REPLACE TABLE ref_maps AS
SELECT * FROM read_csv('{ref_dir}/maps.csv', header = true, all_varchar = true);

CREATE OR REPLACE TABLE ref_weapons AS
SELECT * FROM read_csv('{ref_dir}/weapons.csv', header = true, all_varchar = true);
