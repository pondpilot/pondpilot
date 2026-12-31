/**
 * What a query may call without anybody asking for it. Everything else is
 * unknown: a new function of DuckDB, one of an extension, or a macro.
 *
 * DuckDB says which functions have side effects, but that is not enough:
 * `json_serialize_plan` counts as pure and yet binds any SQL text, which opens
 * the files and URLs in it. So these lists are fixed. They hold what DuckDB 1.5.2
 * calls pure and has nothing to do with files, settings, other SQL or the names
 * of tables in a text, as nobody would look into a view with such a name.
 */
const VALUE_FUNCTIONS = `
  !__postfix !~~ !~~* % & && * ** + - ->> / // <-> << <=> <@ >> @ @> ^ ^@ abs acos acosh add age
  aggregate ago alias any_value apply approx_count_distinct approx_quantile approx_top_k
  arbitrary arg_max arg_max_null arg_max_nulls_last arg_min arg_min_null arg_min_nulls_last
  argmax argmin array_agg array_aggr array_aggregate array_append array_apply array_cat
  array_concat array_contains array_cosine_distance array_cosine_similarity array_cross_product
  array_distance array_distinct array_dot_product array_extract array_filter array_grade_up
  array_has array_has_all array_has_any array_indexof array_inner_product array_intersect
  array_length array_negative_dot_product array_negative_inner_product array_pop_back
  array_pop_front array_position array_prepend array_push_back array_push_front array_reduce
  array_resize array_reverse array_reverse_sort array_select array_slice array_sort
  array_to_json array_to_string array_to_string_comma_default array_transform array_unique
  array_value array_where array_zip ascii asin asinh atan atan2 atanh avg bar base64 bin bit_and
  bit_count bit_length bit_or bit_position bit_xor bitstring bitstring_agg bool_and bool_or
  can_cast_implicitly cardinality cast_to_type cbrt ceil ceiling century char_length
  character_length chr col_description combine concat concat_ws constant_or_null contains corr
  cos cosh cot count count_if count_star countif covar_pop covar_samp create_sort_key cume_dist
  current_catalog current_connection_id current_database current_date current_localtime
  current_localtimestamp current_query current_query_id current_role current_schema
  current_schemas current_transaction_id current_user damerau_levenshtein date_add date_diff
  date_part date_sub date_trunc datediff datepart datesub datetrunc day dayname dayofmonth
  dayofweek dayofyear days_in_month decade decode degrees dense_rank divide editdist3 element_at
  encode ends_with entropy enum_code enum_first enum_last enum_range enum_range_boundary epoch
  epoch_ms epoch_ns epoch_us equi_width_bins era error even exp factorial favg fdiv fill filter
  finalize first first_value flatten floor fmod format format_bytes format_pg_type format_type
  formatreadabledecimalsize formatreadablesize from_base64 from_binary from_hex from_json
  from_json_strict fsum gamma gcd gen_random_uuid generate_series generate_subscripts geomean
  geometric_mean get_bit get_block_size get_current_time get_current_timestamp get_type grade_up
  greatest greatest_common_divisor group_concat hamming has_any_column_privilege
  has_column_privilege has_database_privilege has_foreign_data_wrapper_privilege
  has_function_privilege has_language_privilege has_schema_privilege has_sequence_privilege
  has_server_privilege has_table_privilege has_tablespace_privilege hash hex histogram
  histogram_exact hour icu_sort_key ilike_escape in_search_path inet_client_addr
  inet_client_port inet_server_addr inet_server_port instr is_histogram_other_bin isfinite isinf
  isnan isodow isoyear jaccard jaro_similarity jaro_winkler_similarity json json_array
  json_array_length json_contains json_deserialize_sql json_exists json_extract
  json_extract_path json_extract_path_text json_extract_string json_group_array
  json_group_object json_group_structure json_keys json_merge_patch json_object json_pretty
  json_quote json_serialize_sql json_structure json_transform json_transform_strict json_type
  json_valid json_value julian kahan_sum kurtosis kurtosis_pop lag last last_day last_value
  lcase lcm lead least least_common_multiple left left_grapheme len length length_grapheme
  levenshtein lgamma like_escape list list_aggr list_aggregate list_any_value list_append
  list_apply list_approx_count_distinct list_avg list_bit_and list_bit_or list_bit_xor
  list_bool_and list_bool_or list_cat list_concat list_contains list_cosine_distance
  list_cosine_similarity list_count list_distance list_distinct list_dot_product list_element
  list_entropy list_extract list_filter list_first list_grade_up list_has list_has_all
  list_has_any list_histogram list_indexof list_inner_product list_intersect list_kurtosis
  list_kurtosis_pop list_last list_mad list_max list_median list_min list_mode
  list_negative_dot_product list_negative_inner_product list_pack list_position list_prepend
  list_product list_reduce list_resize list_reverse list_reverse_sort list_select list_sem
  list_skewness list_slice list_sort list_stddev_pop list_stddev_samp list_string_agg list_sum
  list_transform list_unique list_value list_var_pop list_var_samp list_where list_zip listagg
  ln log log10 log2 lower lpad ltrim mad make_date make_time make_timestamp make_timestamp_ms
  make_timestamp_ns make_timestamptz make_type map map_concat map_contains map_contains_entry
  map_contains_value map_entries map_extract map_extract_value map_from_entries map_keys
  map_to_pg_oid map_values max max_by md5 md5_number md5_number_lower md5_number_upper mean
  median microsecond millennium millisecond min min_by minute mismatches mod mode month
  monthname multiply nanosecond nextafter nfc_normalize normalized_interval not_ilike_escape
  not_like_escape now nth_value ntile nullif obj_description octet_length operator ord
  parse_dirname parse_dirpath parse_filename parse_formatted_bytes parse_path percent_rank
  pg_collation_is_visible pg_conf_load_time pg_conversion_is_visible pg_function_is_visible
  pg_get_constraintdef pg_get_expr pg_get_viewdef pg_has_role pg_is_other_temp_schema
  pg_my_temp_schema pg_opclass_is_visible pg_operator_is_visible pg_opfamily_is_visible
  pg_postmaster_start_time pg_size_pretty pg_table_is_visible pg_ts_config_is_visible
  pg_ts_dict_is_visible pg_ts_parser_is_visible pg_ts_template_is_visible pg_type_is_visible
  pg_typeof pi position pow power prefix printf product quantile quantile_cont quantile_disc
  quarter radians random range rank rank_dense reduce regexp_escape regexp_extract
  regexp_extract_all regexp_full_match regexp_matches regexp_replace regexp_split_to_array
  regexp_split_to_table regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope
  regr_sxx regr_sxy regr_syy remap_struct repeat replace replace_type reservoir_quantile reverse
  right right_grapheme round round_even roundbankers row row_number row_to_json rpad rtrim
  second sem session_user set_bit sha1 sha256 shobj_description sign signbit sin sinh skewness
  split split_part sqrt st_asbinary st_astext st_aswkb st_aswkt st_crs st_geomfromwkb
  st_intersects_extent st_setcrs starts_with stats stddev stddev_pop stddev_samp str_split
  str_split_regex strftime string_agg string_split string_split_regex string_to_array
  strip_accents strlen strpos strptime struct_concat struct_contains struct_extract
  struct_extract_at struct_has struct_indexof struct_insert struct_keys struct_pack
  struct_position struct_update struct_values substr substring substring_grapheme subtract
  suffix sum sum_no_overflow sumkahan switch tan tanh time_bucket timetz_byte_comparable
  timezone timezone_hour timezone_minute to_base to_base64 to_binary to_centuries to_days
  to_decades to_hex to_hours to_json to_microseconds to_millennia to_milliseconds to_minutes
  to_months to_quarters to_seconds to_timestamp to_weeks to_years today transaction_timestamp
  translate trim trunc try_strptime txid_current typeof ucase unbin unhex unicode union_extract
  union_tag union_value unlist unnest unpivot_list upper url_decode url_encode user uuid
  uuid_extract_timestamp uuid_extract_version uuidv4 uuidv7 var_pop var_samp variance
  variant_extract variant_normalize variant_to_parquet_variant variant_typeof vector_type
  version wavg week weekday weekofyear weighted_avg xor year yearweek | || ~ ~~ ~~* ~~~
`;

/** Table functions that only read what their arguments say. */
const TABLE_FUNCTIONS = `
  duckdb_columns duckdb_constraints duckdb_databases duckdb_extensions duckdb_functions
  duckdb_indexes duckdb_keywords duckdb_schemas duckdb_tables duckdb_types duckdb_views
  generate_series glob iceberg_metadata iceberg_scan iceberg_snapshots json_each json_tree
  parquet_file_metadata parquet_kv_metadata parquet_metadata parquet_scan parquet_schema
  pragma_version range read_avro read_blob read_csv read_csv_auto read_json read_json_auto
  read_json_objects read_json_objects_auto read_ndjson read_ndjson_auto read_ndjson_objects
  read_parquet read_stat read_text read_xlsx repeat repeat_row sniff_csv summary unnest
`;

/** Options of these functions. The one that keeps bad lines creates a table. */
const OPTIONS = `
  all_varchar allow_moved_paths allow_quoted_nulls auto_detect auto_type_candidates
  binary_as_string buffer_size can_have_nan columns column_names column_types comment compression
  convert_strings_to_integers date_format dateformat decimal_separator delim delimiter dtypes
  empty_as_varchar encoding escape explicit_cardinality field_appearance_threshold
  file_row_number filename files_to_sniff force_not_null format header hive_partitioning hive_types
  hive_types_autocast ignore_errors keep_even map_inference_threshold max_line_size
  maximum_depth maximum_line_size maximum_object_size maximum_sample_files names new_line normalize_names
  null_padding nullstr parallel quote range records recursive rfc_4180 sample_size sep sheet
  skip snapshot_from_id snapshot_from_timestamp stop_at_empty strict_mode thousands
  timestamp_format timestampformat types union_by_name version version_name_format
`;

const toSet = (names: string) => new Set(names.trim().split(/\s+/));
const valueFunctions = toSet(VALUE_FUNCTIONS);
const tableFunctions = toSet(TABLE_FUNCTIONS);
const options = toSet(OPTIONS);

export const isSafeOption = (name: string): boolean => options.has(name.toLowerCase());

export const isSafeFunction = (name: string, isTableFunction: boolean): boolean =>
  isTableFunction
    ? tableFunctions.has(name)
    : valueFunctions.has(name) || name.startsWith('icu_collate_');
