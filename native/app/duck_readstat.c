// ReadStat pulls one observation at a time. DuckDB requests one vector at a
// time. Let the parser pause between vectors rather than re-reading the file
// from the beginning for each page. DuckDB owns every file handle and applies
// the same path policy as its other readers.
#include <duckdb.h>
#include <math.h>
#include <pthread.h>
#include <readstat.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

typedef readstat_error_t (*Parse)(readstat_parser_t *, const char *, void *);

static Parse parser_for(const char *key) {
    if (!strcasecmp(key, "dta")) return readstat_parse_dta;
    if (!strcasecmp(key, "sav") || !strcasecmp(key, "zsav")) return readstat_parse_sav;
    if (!strcasecmp(key, "por")) return readstat_parse_por;
    if (!strcasecmp(key, "sas7bdat")) return readstat_parse_sas7bdat;
    if (!strcasecmp(key, "xpt")) return readstat_parse_xport;
    return NULL;
}

typedef struct {
    char *path, *encoding;
    Parse parse;
    duckdb_file_handle file;
    duckdb_type *types;
    size_t count;
    duckdb_bind_info info;
} StatFile;

typedef struct {
    StatFile *file;
    pthread_t thread;
    pthread_mutex_t lock;
    pthread_cond_t changed;
    duckdb_data_chunk chunk;
    idx_t rows;
    bool started, done, stop;
    readstat_error_t error;
} StatScan;

static int rs_open(const char *path, void *ctx) {
    (void)path;
    return duckdb_file_handle_seek(ctx, 0) == DuckDBSuccess ? 0 : -1;
}
static int rs_close(void *ctx) {
    (void)ctx;
    return 0;
}
static ssize_t rs_read(void *dst, size_t size, void *ctx) {
    return size > INT64_MAX ? -1 : duckdb_file_handle_read(ctx, dst, (int64_t)size);
}
static readstat_off_t rs_seek(readstat_off_t offset, readstat_io_flags_t from, void *ctx) {
    int64_t base = from == READSTAT_SEEK_END ? duckdb_file_handle_size(ctx)
                 : from == READSTAT_SEEK_CUR ? duckdb_file_handle_tell(ctx) : 0;
    if (base < 0 || offset < -base || offset > INT64_MAX - base) return -1;
    return duckdb_file_handle_seek(ctx, base + offset) == DuckDBSuccess ? base + offset : -1;
}

static readstat_parser_t *rs_parser(StatFile *file) {
    readstat_parser_t *parser = readstat_parser_init();
    if (!parser) return NULL;
    readstat_set_io_ctx(parser, file->file);
    readstat_set_open_handler(parser, rs_open);
    readstat_set_close_handler(parser, rs_close);
    readstat_set_read_handler(parser, rs_read);
    readstat_set_seek_handler(parser, rs_seek);
    if (file->encoding) readstat_set_file_character_encoding(parser, file->encoding);
    return parser;
}

static duckdb_type rs_type(readstat_variable_t *var) {
    if (readstat_variable_get_type_class(var) == READSTAT_TYPE_CLASS_STRING) return DUCKDB_TYPE_VARCHAR;
    const char *format = readstat_variable_get_format(var);
    if (format && *format) {
        if (!strncmp(format, "%tcHH", 5) || !strncmp(format, "TIME", 4) || !strncmp(format, "IS8601TM", 8) ||
            !strncmp(format, "E8601TM", 7) || !strncmp(format, "B8601TM", 7) || !strncmp(format, "HHMM", 4) ||
            !strncmp(format, "DTIME", 5) || !strncmp(format, "TOD", 3)) return DUCKDB_TYPE_TIME;
        if (!strncmp(format, "%tc", 3) || !strncmp(format, "%tC", 3) || !strncmp(format, "DATETIME", 8) ||
            !strncmp(format, "DATEAMPM", 8) || !strncmp(format, "MDYAMPM", 7) ||
            !strncmp(format, "YMDHMS", 6) || !strncmp(format, "DTDATE", 6) ||
            strstr(format, "8601DT") || strstr(format, "8601DN")) return DUCKDB_TYPE_TIMESTAMP;
        if (!strncmp(format, "%td", 3) || !strncmp(format, "%d", 2) || strstr(format, "DATE") ||
            !strncmp(format, "YYMMDD", 6) || !strncmp(format, "MMDDYY", 6) || !strncmp(format, "DDMMYY", 6) ||
            !strncmp(format, "WEEKDATX", 8) || strstr(format, "8601DA")) return DUCKDB_TYPE_DATE;
    }
    switch (readstat_variable_get_type(var)) {
    case READSTAT_TYPE_INT8: return DUCKDB_TYPE_TINYINT;
    case READSTAT_TYPE_INT16: return DUCKDB_TYPE_SMALLINT;
    case READSTAT_TYPE_INT32: return DUCKDB_TYPE_INTEGER;
    case READSTAT_TYPE_FLOAT: return DUCKDB_TYPE_FLOAT;
    default: return DUCKDB_TYPE_DOUBLE;
    }
}

static int rs_column(int index, readstat_variable_t *var, const char *label, void *ctx) {
    (void)label;
    StatFile *file = ctx;
    if (index < 0 || (size_t)index != file->count) return READSTAT_HANDLER_ABORT;
    duckdb_type *types = realloc(file->types, (file->count + 1) * sizeof(*types));
    if (!types) return READSTAT_HANDLER_ABORT;
    file->types = types;
    file->types[file->count++] = rs_type(var);
    duckdb_logical_type type = duckdb_create_logical_type(file->types[index]);
    duckdb_bind_add_result_column(file->info, readstat_variable_get_name(var), type);
    duckdb_destroy_logical_type(&type);
    return READSTAT_HANDLER_OK;
}

static void rs_free(void *ctx) {
    StatFile *file = ctx;
    duckdb_destroy_file_handle(&file->file);
    duckdb_free(file->path);
    duckdb_free(file->encoding);
    free(file->types);
    free(file);
}

static void rs_bind(duckdb_bind_info info) {
    StatFile *file = calloc(1, sizeof(*file));
    if (!file) { duckdb_bind_set_error(info, "Could not allocate ReadStat reader"); return; }
    duckdb_value path = duckdb_bind_get_parameter(info, 0);
    duckdb_value format = duckdb_bind_get_named_parameter(info, "format");
    duckdb_value encoding = duckdb_bind_get_named_parameter(info, "encoding");
    file->path = duckdb_get_varchar(path);
    file->encoding = encoding ? duckdb_get_varchar(encoding) : NULL;
    char *specified = format ? duckdb_get_varchar(format) : NULL;
    duckdb_destroy_value(&path);
    duckdb_destroy_value(&format);
    duckdb_destroy_value(&encoding);
    const char *ext = file->path ? strrchr(file->path, '.') : NULL;
    const char *key = specified ? specified : ext ? ext + 1 : "";
    file->parse = parser_for(key);
    duckdb_free(specified);
    if (!file->path || !file->parse) {
        duckdb_bind_set_error(info, "Choose a DTA, SAV, ZSAV, POR, SAS7BDAT or XPT file");
        rs_free(file);
        return;
    }
    duckdb_client_context client = NULL;
    duckdb_table_function_get_client_context(info, &client);
    duckdb_file_system fs = duckdb_client_context_get_file_system(client);
    duckdb_file_open_options options = duckdb_create_file_open_options();
    duckdb_file_open_options_set_flag(options, DUCKDB_FILE_FLAG_READ, true);
    duckdb_state opened = duckdb_file_system_open(fs, file->path, options, &file->file);
    duckdb_destroy_file_open_options(&options);
    duckdb_destroy_file_system(&fs);
    duckdb_destroy_client_context(&client);
    if (opened != DuckDBSuccess) {
        duckdb_bind_set_error(info, "ReadStat could not open the selected file");
        rs_free(file);
        return;
    }
    file->info = info;
    readstat_parser_t *parser = rs_parser(file);
    if (!parser) { duckdb_bind_set_error(info, "Could not allocate ReadStat parser"); rs_free(file); return; }
    readstat_set_variable_handler(parser, rs_column);
    readstat_set_row_limit(parser, 1);
    readstat_error_t result = file->parse(parser, file->path, file);
    readstat_parser_free(parser);
    file->info = NULL;
    if (result != READSTAT_OK || !file->count) {
        duckdb_bind_set_error(info, result ? readstat_error_message(result) : "No variables in ReadStat file");
        rs_free(file);
        return;
    }
    duckdb_bind_set_bind_data(info, file, rs_free);
}

static bool rs_datetime(StatFile *file, double value, duckdb_type type, void *dst, idx_t i) {
    if (!isfinite(value)) return false;
    bool spss = file->parse == readstat_parse_por || file->parse == readstat_parse_sav;
    double epoch = spss ? -141428.0 : -3653.0; // 1582-10-14 and 1960-01-01, in Unix days
    if (type == DUCKDB_TYPE_DATE) {
        double days = epoch + floor(spss ? value / 86400.0 : value);
        if (days <= INT32_MIN || days >= INT32_MAX) return false;
        ((duckdb_date *)dst)[i].days = (int32_t)days;
    } else {
        double seconds = file->parse == readstat_parse_dta ? value / 1000.0 : value;
        if (type == DUCKDB_TYPE_TIME) {
            double time = fmod(seconds, 86400.0);
            ((duckdb_time *)dst)[i].micros = llround((time < 0 ? time + 86400.0 : time) * 1e6);
        } else {
            double micros = (seconds + epoch * 86400.0) * 1e6;
            if (micros <= (double)INT64_MIN || micros >= (double)INT64_MAX) return false;
            ((duckdb_timestamp *)dst)[i].micros = llround(micros);
        }
    }
    return true;
}

// Some readers allocate variable information only when a handler is set.
static int rs_verify(int index, readstat_variable_t *var, const char *label, void *ctx) {
    (void)label;
    StatFile *file = ((StatScan *)ctx)->file;
    return index >= 0 && (size_t)index < file->count && file->types[index] == rs_type(var)
        ? READSTAT_HANDLER_OK : READSTAT_HANDLER_ABORT;
}

static int rs_value(int obs, readstat_variable_t *var, readstat_value_t value, void *ctx) {
    (void)obs;
    StatScan *scan = ctx;
    size_t col = (size_t)readstat_variable_get_index(var);
    if (col >= scan->file->count) return READSTAT_HANDLER_ABORT;
    duckdb_type type = scan->file->types[col];
    duckdb_vector vector = duckdb_data_chunk_get_vector(scan->chunk, col);
    void *dst = duckdb_vector_get_data(vector);
    idx_t i = scan->rows;
    bool valid = !readstat_value_is_missing(value, var);
    if (valid) {
        switch (type) {
        case DUCKDB_TYPE_VARCHAR: {
            const char *text = readstat_string_value(value);
            if (text) duckdb_vector_assign_string_element(vector, i, text);
            else valid = false;
            break;
        }
        case DUCKDB_TYPE_TINYINT: ((int8_t *)dst)[i] = readstat_int8_value(value); break;
        case DUCKDB_TYPE_SMALLINT: ((int16_t *)dst)[i] = readstat_int16_value(value); break;
        case DUCKDB_TYPE_INTEGER: ((int32_t *)dst)[i] = readstat_int32_value(value); break;
        case DUCKDB_TYPE_FLOAT: ((float *)dst)[i] = readstat_float_value(value); break;
        case DUCKDB_TYPE_DOUBLE: ((double *)dst)[i] = readstat_double_value(value); break;
        default: valid = rs_datetime(scan->file, readstat_double_value(value), type, dst, i); break;
        }
    }
    if (!valid) {
        duckdb_vector_ensure_validity_writable(vector);
        duckdb_validity_set_row_invalid(duckdb_vector_get_validity(vector), i);
    }
    if (col + 1 == scan->file->count && ++scan->rows == duckdb_vector_size()) {
        scan->chunk = NULL;
        pthread_cond_signal(&scan->changed);
        while (!scan->chunk && !scan->stop) pthread_cond_wait(&scan->changed, &scan->lock);
    }
    return scan->stop ? READSTAT_HANDLER_ABORT : READSTAT_HANDLER_OK;
}

static void *rs_produce(void *ctx) {
    StatScan *scan = ctx;
    pthread_mutex_lock(&scan->lock);
    readstat_parser_t *parser = rs_parser(scan->file);
    if (parser) {
        readstat_set_variable_handler(parser, rs_verify);
        readstat_set_value_handler(parser, rs_value);
        scan->error = scan->file->parse(parser, scan->file->path, scan);
        readstat_parser_free(parser);
    } else scan->error = READSTAT_ERROR_MALLOC;
    scan->done = true;
    scan->chunk = NULL;
    pthread_cond_signal(&scan->changed);
    pthread_mutex_unlock(&scan->lock);
    return NULL;
}

static void rs_finish(void *ctx) {
    StatScan *scan = ctx;
    if (scan->started) {
        pthread_mutex_lock(&scan->lock);
        scan->stop = true;
        pthread_cond_signal(&scan->changed);
        pthread_mutex_unlock(&scan->lock);
        pthread_join(scan->thread, NULL);
    }
    pthread_cond_destroy(&scan->changed);
    pthread_mutex_destroy(&scan->lock);
    free(scan);
}

static void rs_init(duckdb_init_info info) {
    StatScan *scan = calloc(1, sizeof(*scan));
    if (!scan) { duckdb_init_set_error(info, "Could not allocate ReadStat scan"); return; }
    scan->file = duckdb_init_get_bind_data(info);
    pthread_mutex_init(&scan->lock, NULL);
    pthread_cond_init(&scan->changed, NULL);
    duckdb_init_set_max_threads(info, 1);
    duckdb_init_set_init_data(info, scan, rs_finish);
}

static void rs_fetch(duckdb_function_info info, duckdb_data_chunk output) {
    StatScan *scan = duckdb_function_get_init_data(info);
    pthread_mutex_lock(&scan->lock);
    scan->rows = 0;
    if (!scan->done) {
        scan->chunk = output;
        if (!scan->started) {
            scan->started = pthread_create(&scan->thread, NULL, rs_produce, scan) == 0;
            if (!scan->started) {
                pthread_mutex_unlock(&scan->lock);
                duckdb_function_set_error(info, "Could not start ReadStat reader");
                return;
            }
        }
        pthread_cond_signal(&scan->changed);
        while (scan->chunk) pthread_cond_wait(&scan->changed, &scan->lock);
    }
    if (scan->error) duckdb_function_set_error(info, readstat_error_message(scan->error));
    else duckdb_data_chunk_set_size(output, scan->rows);
    pthread_mutex_unlock(&scan->lock);
}

// Match the extension's FROM 'survey.sav' syntax. The reader still opens the
// file through the active session's read-only DuckDB file system.
static void rs_replacement(duckdb_replacement_scan_info info, const char *path, void *data) {
    (void)data;
    const char *ext = strrchr(path, '.');
    if (!ext || !parser_for(ext + 1)) return;
    duckdb_value value = duckdb_create_varchar(path);
    duckdb_replacement_scan_set_function_name(info, "read_stat");
    duckdb_replacement_scan_add_parameter(info, value);
    duckdb_destroy_value(&value);
}

bool pond_add_readstat(duckdb_database db, duckdb_connection conn) {
    duckdb_table_function fn = duckdb_create_table_function();
    duckdb_table_function_set_name(fn, "read_stat");
    duckdb_logical_type type = duckdb_create_logical_type(DUCKDB_TYPE_VARCHAR);
    duckdb_table_function_add_parameter(fn, type);
    duckdb_table_function_add_named_parameter(fn, "format", type);
    duckdb_table_function_add_named_parameter(fn, "encoding", type);
    duckdb_destroy_logical_type(&type);
    duckdb_table_function_set_bind(fn, rs_bind);
    duckdb_table_function_set_init(fn, rs_init);
    duckdb_table_function_set_function(fn, rs_fetch);
    bool ok = duckdb_register_table_function(conn, fn) == DuckDBSuccess;
    duckdb_destroy_table_function(&fn);
    if (ok) duckdb_add_replacement_scan(db, rs_replacement, NULL, NULL);
    return ok;
}
