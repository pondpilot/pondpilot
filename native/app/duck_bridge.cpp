// This translation unit isolates uses of the pinned DuckDB 2.0.1 C++ ABI.
// No exceptions or C++ ownership cross the FFI.
#include "duck_bridge.h"
#include <duckdb/main/capi/capi_internal.hpp>
#include <duckdb/main/client_context_state.hpp>
#include <duckdb/logging/logger.hpp>
#include <duckdb/parser/parsed_data/create_pragma_function_info.hpp>
#include <duckdb/parser/parsed_data/create_table_function_info.hpp>
#include <duckdb/parser/expression/constant_expression.hpp>
#include <duckdb/parser/expression/function_expression.hpp>
#include <duckdb/parser/expression/columnref_expression.hpp>
#include <duckdb/parser/expression/subquery_expression.hpp>
#include <duckdb/parser/parsed_expression_iterator.hpp>
#include <duckdb/parser/parser.hpp>
#include <duckdb/parser/query_node/select_node.hpp>
#include <duckdb/parser/result_modifier.hpp>
#include <duckdb/parser/tableref/basetableref.hpp>
#include <duckdb/planner/expression/bound_function_expression.hpp>
#include <duckdb/planner/expression_iterator.hpp>
#include <duckdb/planner/operator/logical_get.hpp>
#include <duckdb/planner/planner.hpp>
#include <duckdb/storage/block_allocator.hpp>
#include <duckdb/storage/buffer/buffer_pool.hpp>
#include <duckdb/storage/buffer_manager.hpp>
#include <duckdb/parser/statement/list.hpp>
#include <duckdb/parser/statement/multi_statement.hpp>
#include <duckdb/common/opener_file_system.hpp>
#include <duckdb/common/file_opener.hpp>
#include <duckdb/common/memory_mapped_file.hpp>
#include <duckdb/common/multi_file/multi_file_list.hpp>
#include <duckdb/common/type_visitor.hpp>
#include <duckdb/common/types/column/column_data_collection_segment.hpp>
#include <duckdb/execution/partition_info.hpp>
#include <duckdb/common/vector_operations/vector_operations.hpp>
#include <duckdb/execution/operator/helper/physical_set.hpp>
#include <duckdb/main/client_data.hpp>
#include <duckdb/main/secret/secret_manager.hpp>
#include <duckdb/main/secret/secret_storage.hpp>
#include <duckdb/catalog/catalog.hpp>
#include <duckdb/catalog/catalog_entry/schema_catalog_entry.hpp>
#include <duckdb/catalog/catalog_entry/table_function_catalog_entry.hpp>
#include <duckdb/catalog/catalog_entry/table_catalog_entry.hpp>
#include <duckdb/main/appender.hpp>
#include <duckdb/main/settings.hpp>
#include <duckdb/parser/constraints/list.hpp>
#include <duckdb/catalog/catalog_search_path.hpp>
#include <algorithm>
#include <atomic>
#include <charconv>
#include <condition_variable>
#include <cstring>
#include <filesystem>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <random>
#include <string_view>
#include <unordered_map>

using namespace duckdb;

bool pond_compatible(void) {
    return !strcmp(duckdb_library_version(), "v2.0.1") &&
           !strcmp(DuckDB::LibraryVersion(), "v2.0.1");
}

namespace {
// The pinned Iceberg extension reports some namespace failures only through
// a warning, then uses stale metadata or returns an empty configuration error.
// Inspect that one warning in memory. Never store or forward its contents.
struct IcebergWarnings final : NopLogger {
    const std::string prefix;
    std::atomic<int> status{0};

    IcebergWarnings(ClientContext &ctx, const char *endpoint)
        : NopLogger(ctx.db->GetLogManager()), prefix(std::string("GET ") + endpoint + "/v1/") {}

    bool ShouldLog(const char *, LogLevel level) override { return level == LogLevel::LOG_WARNING; }
    void WriteLogInternal(const char *, LogLevel, const char *message) override {
        std::string_view text(message);
        if (text.substr(0, prefix.size()) != prefix) return;
        auto pos = text.find(' ', prefix.size());
        constexpr std::string_view path = "/namespaces";
        if (pos == text.npos || pos < path.size() || text.substr(pos - path.size(), path.size()) != path) return;
        auto suffix = text.substr(pos);
        if (suffix == " returned Forbidden_403") status = 403;
        else if (suffix == " returned Unauthorized_401") status = 401;
        else if (suffix == " returned NotFound_404") status = 404;
    }
};

// DuckDB replaces the query logger just before StatementBegin. Change only
// the isolated connector connection, while its metadata statement runs.
struct IcebergRead final : ClientContextState {
    shared_ptr<IcebergWarnings> warnings;
    shared_ptr<Logger> previous;

    IcebergRead(ClientContext &ctx, const char *endpoint) : warnings(make_shared_ptr<IcebergWarnings>(ctx, endpoint)) {}
    void StatementBegin(ClientContext &ctx) override {
        previous = ctx.logger;
        ctx.logger = warnings;
    }
    void StatementEnd(ClientContext &ctx) override {
        if (previous) ctx.logger = std::move(previous);
    }
};
} // namespace

duckdb_state pond_iceberg_query(duckdb_connection conn, const char *endpoint, const char *sql,
                                duckdb_result *out, int *http_status) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        const string key = "pondpilot.iceberg";
        auto scope = ctx.registered_state->GetOrCreate<IcebergRead>(key, ctx, endpoint);
        auto result = duckdb_query(conn, sql, out);
        ctx.registered_state->Remove(key);
        *http_status = scope->warnings->status;
        return result;
    } catch (...) {
        return DuckDBError;
    }
}

// Compare the path selected in Blood to its current filesystem target.
// Lexical normalization accepts relative paths without following new links.
bool pond_same_path(const char *selected, const char *resolved) {
    try {
        if (!strcmp(selected, resolved)) return true;
        auto name = std::filesystem::absolute(std::filesystem::u8path(selected)).lexically_normal().u8string();
#ifdef _WIN32
        std::replace(name.begin(), name.end(), '\\', '/');
        return StringUtil::CIEquals(name, resolved);
#else
#ifdef __APPLE__
        // The system temporary directory can be returned under /var/folders.
        if (name.rfind("/var/", 0) == 0 || name.rfind("/tmp/", 0) == 0) name = "/private" + name;
#endif
        return name == resolved;
#endif
    } catch (...) {
        return false;
    }
}

static bool clipboard_file(const std::string &relative, const char *alias) {
    constexpr char prefix[] = "clipboard_";
    if (!alias || std::strncmp(alias, prefix, sizeof(prefix) - 1)) return false;
    auto stamp = alias + sizeof(prefix) - 1;
    auto end = stamp + std::strlen(stamp);
    uint64_t value;
    auto parsed = std::from_chars(stamp, end, value);
    if (parsed.ec != std::errc() || parsed.ptr != end || *stamp == '0') return false;
    auto name = std::string("clipboard/") + alias;
    return relative == name + ".csv" || relative == name + ".tsv" || relative == name + ".json";
}

// A review can run on imported SQL. Build the display path lexically only.
// Resolve links and inspect the file solely after explicit approval.
char *pond_attachment_path(const char *literal) {
    try {
        std::string name(literal);
        if (name.empty() || name[0] == '~' || name.rfind("//", 0) == 0 || name.rfind("\\\\", 0) == 0 ||
            name.find_first_of("\r\n\t") != std::string::npos) return nullptr;
        auto path = std::filesystem::u8path(name);
#ifdef _WIN32
        if (path.has_root_name() && !path.is_absolute()) return nullptr;
        if (name.find(':', path.has_root_name() ? 2 : 0) != std::string::npos) return nullptr;
#else
        if (name.find(':') != std::string::npos) return nullptr;
#endif
        auto ext = path.extension().u8string();
        if (!StringUtil::CIEquals(ext, ".db") && !StringUtil::CIEquals(ext, ".duckdb")) return nullptr;
        auto absolute = std::filesystem::absolute(path).lexically_normal().generic_u8string();
        return strdup(absolute.c_str());
    } catch (...) {
        return nullptr;
    }
}

// The desktop app owns the .../pondpilot directory. An explicitly opened
// database in another directory can have user data beside it. Reserve just
// the known app files and their atomic writes in that case.
bool pond_private_file(const char *path, const char *db, const char *clipboard_alias,
                       const char *const *files, size_t count) {
    namespace fs = std::filesystem;
    try {
        auto folder = fs::u8path(db).parent_path();
        auto candidate = fs::u8path(path);
        auto same = [](const std::string &a, const std::string &b) {
#if defined(_WIN32) || defined(__APPLE__)
            return StringUtil::CIEquals(a, b);
#else
            return a == b;
#endif
        };
        bool entire = same(folder.filename().u8string(), "pondpilot");
        auto reserved = [&](const std::string &name) {
            for (size_t i = 0; i < count; ++i) {
                if (same(name, files[i])) return true;
                if (!name.empty() && name[0] == '.') {
                    auto prefix = std::string(".") + files[i] + ".blood-tmp-";
                    if (same(name.substr(0, prefix.size()), prefix)) return true;
                }
            }
            return false;
        };
        auto root = folder.generic_u8string();
        if (root.empty()) return true;
        auto name = candidate.generic_u8string();
        if (entire && same(name, root)) return true;
        if (root.back() != '/') root += '/';
        if (same(name.substr(0, root.size()), root)) {
            auto relative = name.substr(root.size());
            constexpr char spill[] = "pondpilot.db.tmp/";
            if (reserved(relative) || same(relative.substr(0, sizeof(spill) - 1), spill)) return true;
            if (entire && !clipboard_file(relative, clipboard_alias)) return true;
        }
        // A hard link can place even a transient staging file outside its
        // parent. Enumerate only for multiply linked files, never follow
        // directory symlinks and never grant a file on an inspection error.
        std::error_code error;
        auto links = fs::hard_link_count(candidate, error);
        if (error) return error != std::errc::no_such_file_or_directory;
        if (links <= 1) return false;
        auto matches = [&](const fs::directory_entry &item) {
            if (!fs::is_regular_file(item.symlink_status())) return false;
            return fs::equivalent(item.path(), candidate);
        };
        if (entire) {
            for (const auto &item : fs::recursive_directory_iterator(folder))
                if (matches(item)) return true;
        } else {
            for (const auto &item : fs::directory_iterator(folder))
                if (reserved(item.path().filename().u8string()) && matches(item)) return true;
        }
        return false;
    } catch (...) {
        return true;
    }
}

// DuckDB grants its storage manager the managed DB and WAL files when
// enable_external_access is disabled. Keep those exact file permissions
// across live grant changes. The SQL-facing file system additionally requires
// an explicit source grant, so queries cannot read the managed DB, WAL or spill.
namespace {
constexpr auto grants_key = "pondpilot.files";

struct Grants : ClientContextState {
    string managed;
    std::mutex mutex;
    std::unordered_map<string, PondFileId> paths;
    // A salted digest of the MotherDuck token in use, never the token.
    const uint64_t salt = std::random_device{}() | static_cast<uint64_t>(std::random_device{}()) << 32;
    std::optional<hash_t> account;
};

struct SearchCatalogs : ClientContextState {
    identifier_map_t<idx_t> ids;
};

class SessionFiles final : public OpenerFileSystem {
    ClientContext &context;
    shared_ptr<Grants> grants;
    std::unordered_map<string, PondFileId> attaching;
    // An SQL result can depend on a file through a view or an explicit
    // reader. Remember actual grants used by this connection, independently
    // of subsequent changes to the editor text. Guarded by grants->mutex.
    std::unordered_map<string, PondFileId> inputs;
    bool tracking = false;

    static void verify(const PondFileId &id, const FileMetadata &stat) {
        if (!id.present || stat.file_type != FileType::FILE_TYPE_REGULAR ||
            !stat.device_id.IsValid() || stat.device_id.GetIndex() != id.device ||
            !stat.file_id.IsValid() || stat.file_id.GetIndex() != id.file)
            throw PermissionException("This file changed. Refresh the source in the explorer.");
    }

    PondFileId check(const string &path) {
        // Preserve DuckDB's typed permission error for an ungranted URI. The
        // Iceberg connector reviews that URI before granting a metadata file.
        VerifyCanAccessFile(path);
        auto &config = DBConfig::GetConfig(context);
        auto name = config.SanitizeAllowedPath(path, GetOpener());
        PondFileId id;
        {
            std::lock_guard<std::mutex> guard(grants->mutex);
            const auto &paths = attaching.empty() ? grants->paths : attaching;
            auto grant = paths.find(name);
            if (grant == paths.end()) throw PermissionException("This file is not an approved data source.");
            id = grant->second;
            if (tracking && attaching.empty() && id.present) inputs.emplace(name, id);
        }
        if (!FileSystem::IsRemoteFile(name)) {
            auto stat = GetFileSystem().GetStatsIfExists(OpenFileInfo(name), GetOpener());
            if (stat) verify(id, *stat);
            else if (id.present) throw PermissionException("This source is missing. Reconnect it in the explorer.");
        }
        return id;
    }
    [[noreturn]] static void read_only() {
        throw PermissionException("Data sources are read-only. Use Export to save results.");
    }

public:
    SessionFiles(ClientContext &ctx, shared_ptr<Grants> policy) : context(ctx), grants(std::move(policy)) {}
    void TrackResult(bool enabled) {
        std::lock_guard<std::mutex> guard(grants->mutex);
        if (enabled) inputs.clear();
        tracking = enabled;
    }
    bool Revoked() {
        std::lock_guard<std::mutex> guard(grants->mutex);
        for (const auto &[path, id] : inputs) {
            auto now = grants->paths.find(path);
            if (now == grants->paths.end() || !now->second.present ||
                now->second.device != id.device || now->second.file != id.file) return true;
        }
        return false;
    }
    // The catalog lock serializes DuckDB's global allow-list updates. Only
    // this connection can open the reviewed file, and only during ATTACH.
    // Later SQL uses the read-only catalog, never a raw path grant.
    bool Attach(duckdb_connection conn, const char *sql, const char *path, PondFileId file,
                PondFileId wal, duckdb_result *out) {
        auto &config = DBConfig::GetConfig(context);
        auto before = config.GetAllowedPaths();
        auto during = before;
        std::unordered_map<string, PondFileId> local;
        for (const auto &name : {string(path), string(path) + ".wal"}) {
            auto resolved = config.SanitizeAllowedPath(name);
            if (!pond_same_path(name.c_str(), resolved.c_str())) return false;
            local.emplace(resolved, name == path ? file : wal);
            during.emplace_back(std::move(resolved));
        }
        {
            std::lock_guard<std::mutex> guard(grants->mutex);
            config.SetAllowedPaths(during);
            attaching.swap(local);
        }
        duckdb_state status = DuckDBError;
        try {
            status = duckdb_query(conn, sql, out);
        } catch (...) {
            // Keep revocation unconditional even if a native component
            // unexpectedly throws through the DuckDB C API.
        }
        {
            std::lock_guard<std::mutex> guard(grants->mutex);
            attaching.clear();
            config.SetAllowedPaths(before);
        }
        return status == DuckDBSuccess;
    }
    FileSystem &GetFileSystem() const override { return *DBConfig::GetConfig(context).file_system; }
    optional_ptr<FileOpener> GetOpener() const override { return ClientData::Get(context).file_opener.get(); }

    unique_ptr<FileHandle> OpenFileExtended(const OpenFileInfo &file, FileOpenFlags flags,
                                            optional_ptr<FileOpener> opener) override {
        if (flags.OpenForWriting()) read_only();
        auto id = check(file.path);
        auto handle = OpenerFileSystem::OpenFileExtended(file, flags, opener);
        // Validate the opened descriptor too. A rename or symlink exchange
        // between the path checks and open must never transfer a grant.
        if (handle && (id.present || !FileSystem::IsRemoteFile(file.path))) verify(id, handle->Stats());
        return handle;
    }
    unique_ptr<MemoryMappedFile> MemoryMapFile(const OpenFileInfo &file, FileOpenFlags flags,
                                               const MMapOptions &opts, optional_ptr<FileOpener> opener) override {
        if (flags.OpenForWriting()) read_only();
        // A MemoryMappedFile exposes no backing descriptor to verify.
        // Local attachments use ordinary read-only file handles.
        check(file.path);
        if (!FileSystem::IsRemoteFile(file.path))
            throw PermissionException("Use normal file access for local data sources.");
        return OpenerFileSystem::MemoryMapFile(file, flags, opts, opener);
    }
    vector<OpenFileInfo> Glob(const string &path, FileOpener *opener) override {
        check(path);
        return OpenerFileSystem::Glob(path, opener);
    }
    unique_ptr<MultiFileList> GlobFilesExtended(const string &path, const FileGlobInput &input,
                                                optional_ptr<FileOpener> opener) override {
        check(path);
        return OpenerFileSystem::GlobFilesExtended(path, input, opener);
    }
    bool FileExists(const string &path, optional_ptr<FileOpener> opener) override {
        check(path);
        return OpenerFileSystem::FileExists(path, opener);
    }
    optional<FileMetadata> GetStatsIfExists(const OpenFileInfo &file, optional_ptr<FileOpener> opener) override {
        check(file.path);
        return OpenerFileSystem::GetStatsIfExists(file, opener);
    }
    bool ListFilesExtended(const string &directory, const std::function<void(OpenFileInfo &)> &callback,
                           optional_ptr<FileOpener> opener) override {
        check(directory);
        return OpenerFileSystem::ListFilesExtended(directory, callback, opener);
    }
    bool CreateDirectoryExtended(const string &, const CreateDirectoryOptions &, optional_ptr<FileOpener>) override {
        read_only();
    }
    bool RemoveDirectoryExtended(const string &, const RemoveDirectoryOptions &, optional_ptr<FileOpener>) override {
        read_only();
    }
    void MoveFile(const string &, const string &, optional_ptr<FileOpener>) override { read_only(); }
    void RemoveFile(const string &, optional_ptr<FileOpener>) override { read_only(); }
    bool TryRemoveFile(const string &, optional_ptr<FileOpener>) override { read_only(); }
    void RemoveFiles(const vector<string> &, optional_ptr<FileOpener>) override { read_only(); }
};
}

static SessionFiles &session_files(duckdb_connection conn) {
    auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
    if (!ctx.registered_state->Get<Grants>(grants_key)) throw InternalException("Missing workspace file policy");
    return static_cast<SessionFiles &>(*ClientData::Get(ctx).client_file_system);
}

bool pond_track_result(duckdb_connection conn, bool enabled) {
    try {
        session_files(conn).TrackResult(enabled);
        return true;
    } catch (...) {
        return false;
    }
}

bool pond_revoked_file(duckdb_connection conn) {
    try {
        return session_files(conn).Revoked();
    } catch (...) {
        return true;
    }
}

bool pond_attach_file(duckdb_connection conn, const char *sql, const char *path, PondFileId file,
                      PondFileId wal, duckdb_result *out) {
    try {
        return session_files(conn).Attach(conn, sql, path, file, wal, out);
    } catch (...) {
        return false;
    }
}

// DuckDB opens a database's .wal file without a client transaction. Such a
// lookup in the default "memory" storage misses a new secret, and still finds
// a dropped one, for as long as any older transaction remains open. This
// storage is a locked map without snapshots, shared by the whole workspace.
bool pond_add_secrets(duckdb_connection conn) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        SecretManager::Get(ctx).LoadSecretStorage(make_uniq<TransactionSecretStorage>("pondpilot"));
        return true;
    } catch (...) {
        return false;
    }
}

static void set_plugin_option(ClientContext &ctx, const char *name, const char *value) {
    // The workspace configuration is locked, and tabs must not change these.
    ExtensionOption option;
    if (!DBConfig::GetConfig(ctx).TryGetExtensionOption(Identifier(name), option))
        throw InvalidInputException("Missing plug-in setting");
    PhysicalSet::SetExtensionVariable(ctx, Identifier(name), option, SetScope::AUTOMATIC, Value(value));
}

int pond_motherduck_session(duckdb_connection conn, const char *token) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        auto grants = ctx.registered_state->Get<Grants>(grants_key);
        if (!grants) return 1;
        const auto id = CombineHash(Hash(token, std::strlen(token)), Hash(grants->salt));
        std::lock_guard<std::mutex> guard(grants->mutex);
        if (grants->account && *grants->account == id) return 0;
        // The default mode shares its attached databases with every client of
        // the account. Detaching one here would detach it for them as well.
        // Neither setting can change after the first successful request.
        if (!grants->account) set_plugin_option(ctx, "motherduck_attach_mode", "single");
        try {
            set_plugin_option(ctx, "motherduck_token", token);
        } catch (...) {
            return grants->account ? 2 : 1;
        }
        grants->account = id;
        return 0;
    } catch (...) {
        return 1;
    }
}

namespace {
struct AllowServer {
    LocalUserSettings &settings;
    explicit AllowServer(ClientContext &ctx) : settings(ctx.config.user_settings) {
        settings.SetUserSetting(EnableExternalAccessSetting::SettingIndex, Value::BOOLEAN(true));
    }
    ~AllowServer() { settings.ClearSetting(EnableExternalAccessSetting::SettingIndex); }
};

void set_global(ClientContext &ctx, const char *name, Value value) {
    ExtensionOption option;
    if (!DBConfig::GetConfig(ctx).TryGetExtensionOption(name, option)) throw InvalidInputException("Unknown setting %s", name);
    PhysicalSet::SetExtensionVariable(ctx, name, option, SetScope::GLOBAL, std::move(value));
}

// Neither service can change a table in one statement that starts with SELECT.
// A WITH can, and so can what follows a semicolon or Snowflake's ->>. Refuse
// both wherever they are, as well as a comment in front, rather than follow
// the quoting and comments of two other languages. Drops a final semicolon,
// as both functions put the statement into another one.
bool only_selects(Value &statement) {
    if (statement.IsNull()) return false;
    auto sql = statement.ToString();
    StringUtil::Trim(sql);
    if (!sql.empty() && sql.back() == ';') sql.pop_back();
    statement = Value(sql);
    return sql.size() > 6 && StringUtil::CIEquals(sql.substr(0, 6), "select") && !StringUtil::CharacterIsAlphaNumeric(sql[6]) &&
           sql[6] != '_' && sql.find(';') == string::npos && sql.find("->>") == string::npos;
}

table_function_bind_t snowflake_bind = nullptr, databricks_bind = nullptr;

unique_ptr<FunctionData> guarded_snowflake(ClientContext &ctx, TableFunctionBindInput &input, vector<LogicalType> &types,
                                           vector<Identifier> &names) {
    if (input.inputs[1].IsNull() || !only_selects(input.inputs[0]))
        throw PermissionException("PondPilot only reads from Snowflake. Use a single SELECT here.");
    // Scripts know the name of the connection, not of its credentials.
    const string name = input.inputs[1].ToString(), lead = "pond_remote_";
    if (!StringUtil::StartsWith(name, lead)) input.inputs[1] = Value(lead + name);
    return snowflake_bind(ctx, input, types, names);
}

unique_ptr<FunctionData> guarded_databricks(ClientContext &ctx, TableFunctionBindInput &input, vector<LogicalType> &types,
                                            vector<Identifier> &names) {
    if (input.inputs[0].IsNull() || !only_selects(input.inputs[1]))
        throw PermissionException("PondPilot only reads from Databricks. Use a single SELECT here.");
    AllowServer allow(ctx);
    return databricks_bind(ctx, input, types, names);
}

// DuckDB learns neither keys nor required columns from SQL Server. The rows
// are those of the other servers, and "n" marks a column without NULL.
constexpr const char *MSSQL_KEYS = R"(SELECT s.name a, t.name b, c.name c, 'f' d, rs.name e, rt.name f, rc.name g, 1 h, k.name i, f.constraint_column_id j
FROM sys.foreign_key_columns f JOIN sys.foreign_keys k ON k.object_id = f.constraint_object_id
JOIN sys.objects t ON t.object_id = f.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.columns c ON c.object_id = f.parent_object_id AND c.column_id = f.parent_column_id
JOIN sys.objects rt ON rt.object_id = f.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
JOIN sys.columns rc ON rc.object_id = f.referenced_object_id AND rc.column_id = f.referenced_column_id
UNION ALL SELECT s.name, t.name, c.name, CASE i.is_primary_key WHEN 1 THEN 'p' ELSE 'u' END, '', '', '',
(SELECT count(*) FROM sys.index_columns o WHERE o.object_id = i.object_id AND o.index_id = i.index_id AND o.is_included_column = 0), i.name, x.key_ordinal
FROM sys.indexes i JOIN sys.index_columns x ON x.object_id = i.object_id AND x.index_id = i.index_id AND x.is_included_column = 0
JOIN sys.objects t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.columns c ON c.object_id = x.object_id AND c.column_id = x.column_id
WHERE i.is_unique = 1 AND i.has_filter = 0 AND t.type IN ('U', 'V')
UNION ALL SELECT s.name, t.name, c.name, 'n', '', '', '', 1, '', c.column_id
FROM sys.columns c JOIN sys.objects t ON t.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
WHERE c.is_nullable = 0 AND t.type IN ('U', 'V')
ORDER BY 1, 2, 9, 10)";

// Whether T-SQL can only be one query. SQL Server has no read-only mode, and a
// second statement needs no semicolon. But each one that could come after a
// query starts with a reserved word, so look for those outside of quotes.
bool tsql_only_selects(const string &sql) {
    static const std::set<string> refused = {"INSERT", "UPDATE", "DELETE", "MERGE", "INTO", "EXEC", "EXECUTE", "CREATE", "ALTER", "DROP",
        "TRUNCATE", "GRANT", "REVOKE", "DENY", "DECLARE", "SET", "SETUSER", "BEGIN", "COMMIT", "ROLLBACK", "SAVE", "USE", "BACKUP", "RESTORE",
        "DUMP", "LOAD", "DBCC", "KILL", "SHUTDOWN", "RECONFIGURE", "CHECKPOINT", "REVERT", "WAITFOR", "WRITETEXT", "UPDATETEXT", "TRIGGER",
        "BULK", "OPEN", "CLOSE", "DEALLOCATE", "IF", "WHILE", "GOTO", "RETURN", "PRINT", "RAISERROR", "THROW", "SEND", "RECEIVE",
        "OPENROWSET", "OPENQUERY", "OPENDATASOURCE"};
    string word, before;
    bool started = false;
    // Neither a comment nor a letter of another script has a place out here.
    for (idx_t i = 0; i < sql.size();) {
        const char c = sql[i];
        const char after = i + 1 < sql.size() ? sql[i + 1] : 0;
        if (c == '\'' || c == '"' || c == '[') {
            const char close = c == '[' ? ']' : c;
            for (i++;; i++) {
                if (i >= sql.size()) return false;
                if (sql[i] != close) continue;
                if (i + 1 >= sql.size() || sql[i + 1] != close) break;
                i++;
            }
            i++;
            before.clear();
            continue;
        }
        if (static_cast<unsigned char>(c) > 126 || (c < 32 && c != '\n' && c != '\r' && c != '\t') || c == ';' ||
            (c == '-' && after == '-') || (c == '/' && after == '*')) return false;
        const auto letter = [](char x) { return StringUtil::CharacterIsAlpha(x) || x == '_' || x == '@' || x == '#' || x == '$'; };
        if (StringUtil::CharacterIsDigit(c)) {
            // 1INSERT is a number and a word. Nobody needs to write that.
            while (i < sql.size() && StringUtil::CharacterIsDigit(sql[i])) i++;
            idx_t end = i;
            while (end < sql.size() && (letter(sql[end]) || StringUtil::CharacterIsDigit(sql[end]))) end++;
            const auto tail = StringUtil::Upper(sql.substr(i, end - i));
            for (const auto &name : refused) if (tail.find(name) != string::npos) return false;
            i = end;
            continue;
        }
        if (!letter(c)) {
            if (!started && c != '(' && !StringUtil::CharacterIsSpace(c)) return false;
            i++;
            continue;
        }
        idx_t end = i;
        while (end < sql.size() && (letter(sql[end]) || StringUtil::CharacterIsDigit(sql[end]))) end++;
        word = StringUtil::Upper(sql.substr(i, end - i));
        i = end;
        if (!started && word != "SELECT" && word != "WITH") return false;
        started = true;
        if (refused.count(word) || (before == "NEXT" && word == "VALUE")) return false;
        before = word;
    }
    return started;
}

// These send T-SQL as it is, also on a read-only attachment. The extension
// uses them itself, to let the server work out totals and joins.
std::map<string, table_function_bind_t> mssql_binds;

unique_ptr<FunctionData> guarded_mssql(ClientContext &ctx, TableFunctionBindInput &input, vector<LogicalType> &types,
                                       vector<Identifier> &names) {
    const auto known = mssql_binds.find(input.table_function.GetName().GetIdentifierName());
    if (known == mssql_binds.end() || input.inputs.size() < 2 || input.inputs[1].IsNull() || !tsql_only_selects(input.inputs[1].ToString()))
        throw PermissionException("PondPilot only reads from SQL Server. Use a single SELECT here.");
    return known->second(ctx, input, types, names);
}
}

bool pond_guard_mssql(duckdb_connection conn) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        // It gives up on a query after 30 seconds. Here the user cancels.
        set_global(ctx, "mssql_query_timeout", Value::BIGINT(0));
        set_global(ctx, "mssql_connection_limit", Value::BIGINT(16));
        // Otherwise a column is an MSSQL_VARCHAR(80) where others are a VARCHAR.
        set_global(ctx, "mssql_catalog_native_types", Value::BOOLEAN(false));
        ctx.RunFunctionInTransaction([&] {
            auto &catalog = Catalog::GetSystemCatalog(ctx);
            vector<reference<TableFunctionCatalogEntry>> found;
            // A later version of the extension can have more of them.
            catalog.GetSchema(ctx, DEFAULT_SCHEMA).Scan(ctx, CatalogType::TABLE_FUNCTION_ENTRY, [&](CatalogEntry &entry) {
                const auto name = entry.name.GetIdentifierName();
                if (entry.type == CatalogType::TABLE_FUNCTION_ENTRY && StringUtil::StartsWith(name, "mssql_") &&
                    name != "mssql_catalog_scan" && name != "mssql_pool_stats")
                    found.push_back(entry.Cast<TableFunctionCatalogEntry>());
            });
            for (auto &entry : found) {
                const auto name = entry.get().name;
                TableFunctionSet set(name);
                for (const auto &known : entry.get().functions.functions) {
                    TableFunction function(*known);
                    if (function.bind != guarded_mssql && StringUtil::StartsWith(name.GetIdentifierName(), "mssql_scan"))
                        mssql_binds[name.GetIdentifierName()] = function.bind;
                    function.bind = guarded_mssql;
                    set.AddFunction(function);
                }
                CreateTableFunctionInfo info(std::move(set));
                info.on_conflict = OnCreateConflict::REPLACE_ON_CONFLICT;
                catalog.CreateTableFunction(ctx, info);
            }
            if (!mssql_binds.count("mssql_scan")) throw InternalException("Missing query function");
        });
        return true;
    } catch (...) {
        return false;
    }
}

bool pond_guard_warehouse(duckdb_connection conn, const char *kind, const char *authorities) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        const bool snowflake = !std::strcmp(kind, "snowflake");
        // BigQuery's functions refuse to write through a read-only connection,
        // and any other project while external access is off. The client has to
        // read the certificates of the system from the file that tabs may open.
        if (!std::strcmp(kind, "bigquery")) {
            if (*authorities) set_global(ctx, "bq_curl_ca_bundle_path", Value(authorities));
            set_global(ctx, "bq_experimental_use_info_schema", Value::BOOLEAN(true));
            return true;
        }
        // Its HTTP client does not find the certificates of the system.
        if (!snowflake && *authorities) {
            set_global(ctx, "dbx_ca_cert", Value(authorities));
        }
        ctx.RunFunctionInTransaction([&] {
            auto &catalog = Catalog::GetSystemCatalog(ctx);
            const Identifier name(snowflake ? "snowflake_query" : "databricks_query");
            auto &entry = catalog.GetEntry<TableFunctionCatalogEntry>(ctx, QualifiedName(Identifier(), DEFAULT_SCHEMA, name));
            auto &original = snowflake ? snowflake_bind : databricks_bind;
            const auto guard = snowflake ? guarded_snowflake : guarded_databricks;
            TableFunctionSet set(name);
            for (const auto &known : entry.functions.functions) {
                TableFunction function(*known);
                if (function.bind != guard) {
                    if (original && original != function.bind) throw InternalException("Unexpected query function");
                    original = function.bind;
                }
                function.bind = guard;
                set.AddFunction(function);
            }
            CreateTableFunctionInfo info(std::move(set));
            info.on_conflict = OnCreateConflict::REPLACE_ON_CONFLICT;
            catalog.CreateTableFunction(ctx, info);
        });
        return true;
    } catch (...) {
        return false;
    }
}

static unique_ptr<FunctionData> sealed_bind(ClientContext &, TableFunctionBindInput &, vector<LogicalType> &,
                                            vector<Identifier> &) {
    throw PermissionException("Access tokens are not available to queries.");
}
static void sealed_pragma(ClientContext &, const FunctionParameters &) {
    throw PermissionException("Access tokens are not available to queries.");
}

bool pond_motherduck_seal(duckdb_connection conn) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        ctx.RunFunctionInTransaction([&] {
            auto &catalog = Catalog::GetSystemCatalog(ctx);
            for (auto name : {"get_md_token", "md_access_tokens"}) {
                CreateTableFunctionInfo info(TableFunction(name, vector<LogicalType>(), nullptr, sealed_bind));
                info.on_conflict = OnCreateConflict::REPLACE_ON_CONFLICT;
                catalog.CreateTableFunction(ctx, info);
            }
            CreatePragmaFunctionInfo info(PragmaFunction::PragmaStatement("print_md_token", sealed_pragma));
            info.on_conflict = OnCreateConflict::REPLACE_ON_CONFLICT;
            catalog.CreatePragmaFunction(ctx, info);
        });
        return true;
    } catch (...) {
        return false;
    }
}

bool pond_add_servers(duckdb_connection conn) {
    return duckdb_query(conn, "ATTACH ':memory:' AS " POND_SERVERS " (HIDDEN true);"
        "CREATE TABLE " POND_SERVERS ".main.spaces(catalog VARCHAR, schema VARCHAR);"
        "CREATE TABLE " POND_SERVERS ".main.objects(catalog VARCHAR, schema VARCHAR, name VARCHAR);"
        "CREATE TABLE " POND_SERVERS ".main.fields(catalog VARCHAR, schema VARCHAR, name VARCHAR, position BIGINT, "
        "label VARCHAR, type VARCHAR, pk BOOLEAN, required BOOLEAN, uq BOOLEAN);"
        "CREATE TABLE " POND_SERVERS ".main.links(catalog VARCHAR, schema VARCHAR, name VARCHAR, label VARCHAR, "
        "other_schema VARCHAR, other VARCHAR, other_label VARCHAR, position BIGINT)", nullptr) == DuckDBSuccess;
}

duckdb_state pond_attach_server(duckdb_connection conn, const char *sql, duckdb_result *out) {
    try {
        AllowServer allow(*reinterpret_cast<Connection *>(conn)->context);
        return duckdb_query(conn, sql, out);
    } catch (...) {
        return DuckDBError;
    }
}

namespace {
struct ServerField { string label, type; bool pk, required, uq; };
struct ServerObject { string schema, name; vector<ServerField> fields; };
struct ServerLink { string schema, name, label, other_schema, other, other_label; };

// DuckDB learns no foreign keys from either server, and no primary keys from
// MySQL. Each row is a column of a key: its table, and for a foreign key the
// column that it points to. The last value counts the columns of a unique key.
constexpr const char *POSTGRES_KEYS = R"(SELECT n.nspname::text, c.relname::text, a.attname::text, 'f', rn.nspname::text, rc.relname::text, ra.attname::text, 1
FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_class rc ON rc.oid = k.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS u(col, ref, nr)
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.col JOIN pg_attribute ra ON ra.attrelid = rc.oid AND ra.attnum = u.ref
WHERE k.contype = 'f' AND k.conparentid = 0 ORDER BY n.nspname, c.relname, k.conname, u.nr)";
constexpr const char *MYSQL_KEYS = R"(SELECT k.table_schema, k.table_name, k.column_name,
CASE WHEN k.referenced_table_name IS NOT NULL THEN 'f' WHEN k.constraint_name = 'PRIMARY' THEN 'p' ELSE 'u' END,
coalesce(k.referenced_table_schema, ''), coalesce(k.referenced_table_name, ''), coalesce(k.referenced_column_name, ''),
(SELECT count(*) FROM information_schema.key_column_usage o WHERE o.constraint_schema = k.constraint_schema
 AND o.constraint_name = k.constraint_name AND o.table_schema = k.table_schema AND o.table_name = k.table_name)
FROM information_schema.key_column_usage k WHERE k.table_schema NOT IN ('mysql', 'sys', 'performance_schema', 'information_schema')
ORDER BY k.table_schema, k.table_name, k.constraint_name, k.ordinal_position)";

// Optional. A user without access to them still gets the tables.
vector<ServerLink> server_keys(Connection &connection, const string &catalog, const string &kind, vector<ServerObject> &objects) {
    vector<ServerLink> links;
    // Its keys are only hints, and each dataset would need a query for them.
    if (kind == "bigquery") return links;
    const bool mssql = kind == "mssql";
    const auto sql = mssql ? MSSQL_KEYS : kind == "mysql" ? MYSQL_KEYS : POSTGRES_KEYS;
    auto result = connection.Query("SELECT * FROM " + kind + (mssql ? "_scan(" : "_query(") + Value(catalog).ToSQLString() +
                                   ", " + Value(sql).ToSQLString() + ")");
    if (result->HasError() || result->ColumnCount() < 8) return links;
    std::map<std::pair<string, string>, ServerObject *> known;
    for (auto &object : objects) known[{object.schema, object.name}] = &object;
    const auto &rows = result->Collection();
    for (idx_t row = 0; row < rows.Count(); row++) {
        string cell[8];
        for (idx_t i = 0; i < 8; i++) cell[i] = rows.GetValue(i, row).ToString();
        const auto object = known.find({cell[0], cell[1]});
        if (object == known.end()) continue;
        if (cell[3] == "f") {
            if (known.count({cell[4], cell[5]})) links.push_back({cell[0], cell[1], cell[2], cell[4], cell[5], cell[6]});
            continue;
        }
        for (auto &field : object->second->fields) {
            if (field.label != cell[2]) continue;
            if (cell[3] == "n") field.required = true;
            else if (cell[3] == "p") field.pk = true;
            else if (cell[7] == "1") field.uq = true;
        }
    }
    return links;
}

bool server_internal(const string &schema) {
    static const char *const names[] = {"pg_catalog", "information_schema", "pg_toast", "performance_schema", "mysql", "sys"};
    return std::any_of(std::begin(names), std::end(names), [&](const char *name) { return schema == name; });
}

ServerObject describe_server(const string &schema, TableCatalogEntry &table) {
    ServerObject object{schema, table.name.GetIdentifierName(), {}};
    for (const auto &column : table.GetColumns().Logical())
        object.fields.push_back({column.Name().GetIdentifierName(), column.Type().ToString(), false, false, false});
    for (const auto &constraint : table.GetConstraints()) {
        if (constraint->type == ConstraintType::NOT_NULL) {
            object.fields.at(constraint->Cast<NotNullConstraint>().index.index).required = true;
        } else if (constraint->type == ConstraintType::UNIQUE) {
            const auto &key = constraint->Cast<UniqueConstraint>();
            const auto columns = key.GetLogicalIndexes(table.GetColumns());
            for (const auto &column : columns) {
                auto &field = object.fields.at(column.index);
                if (key.IsPrimaryKey()) field.pk = true;
                else if (columns.size() == 1) field.uq = true;
            }
        }
    }
    return object;
}
}

// Snowflake only learns the columns of a table when it is used, and Databricks
// asks for one schema after the other. This is one statement for all of them.
static string snowflake_columns(const string &database) {
    const auto name = "\"" + StringUtil::Replace(database, "\"", "\"\"") + "\"";
    return "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, NUMERIC_PRECISION, NUMERIC_SCALE FROM " + name +
           ".INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION";
}

static string databricks_columns(const string &catalog) {
    const auto name = "`" + StringUtil::Replace(catalog, "`", "``") + "`.information_schema.";
    return "SELECT t.table_schema, t.table_name, c.column_name, c.full_data_type, c.is_nullable FROM " + name + "tables t LEFT JOIN " + name +
           "columns c ON t.table_schema = c.table_schema AND t.table_name = c.table_name "
           "WHERE t.table_schema <> 'information_schema' ORDER BY t.table_schema, t.table_name, c.ordinal_position";
}

// The types as the two extensions report them for the rows of a table.
static string snowflake_type(const string &type, const string &precision, const string &scale) {
    static const std::pair<const char *, const char *> known[] = {
        {"TEXT", "VARCHAR"}, {"FLOAT", "DOUBLE"}, {"TIMESTAMP_NTZ", "TIMESTAMP"}, {"TIMESTAMP_LTZ", "TIMESTAMP WITH TIME ZONE"},
        {"TIMESTAMP_TZ", "TIMESTAMP WITH TIME ZONE"}, {"VARIANT", "VARCHAR"}, {"OBJECT", "VARCHAR"}, {"ARRAY", "VARCHAR"},
        {"BINARY", "BLOB"}, {"GEOGRAPHY", "GEOMETRY"}};
    if (type == "NUMBER") return "DECIMAL(" + (precision.empty() || precision == "NULL" ? "38" : precision) + "," +
                                 (scale.empty() || scale == "NULL" ? "0" : scale) + ")";
    for (const auto &[from, to] : known) if (type == from) return to;
    return type;
}

// The database, or the catalog of Databricks, that the connection is for.
static string warehouse_database(ClientContext &ctx, const string &secret) {
    string name;
    ctx.RunFunctionInTransaction([&] {
        auto entry = SecretManager::Get(ctx).GetSecretByName(CatalogTransaction::GetSystemCatalogTransaction(ctx), secret);
        if (!entry) throw InvalidInputException("The credentials of this connection are gone.");
        const auto &values = dynamic_cast<const KeyValueSecret &>(*entry->secret);
        auto value = values.TryGetValue("database");
        if (value.IsNull()) value = values.TryGetValue("catalog");
        name = value.ToString();
    });
    return name;
}

static void list_warehouse(Connection &connection, bool snowflake, const string &alias, const string &secret, const string &database,
                           vector<string> &spaces, vector<ServerObject> &objects) {
    const auto sql = Value(snowflake ? snowflake_columns(database) : databricks_columns(database)).ToSQLString();
    auto result = connection.Query(snowflake
        ? "SELECT * FROM snowflake_query(" + sql + ", " + Value(secret).ToSQLString() + ")"
        : "SELECT * EXCLUDE (full_data_type) REPLACE (coalesce(column_name, '') AS column_name), "
          "databricks_type_mapping(coalesce(full_data_type, 'STRING')) FROM databricks_query(" + Value(alias).ToSQLString() + ", " + sql + ")");
    if (result->HasError()) result->ThrowError();
    const auto &rows = result->Collection();
    for (auto &row : rows.Rows()) {
        auto cell = [&](idx_t i) { return row.GetValue(i).ToString(); };
        const auto schema = cell(0), table = cell(1), column = cell(2);
        if (spaces.empty() || spaces.back() != schema) spaces.push_back(schema);
        if (objects.empty() || objects.back().schema != schema || objects.back().name != table) objects.push_back({schema, table, {}});
        if (column.empty()) continue;
        const auto nullable = snowflake ? cell(4) : cell(3);
        objects.back().fields.push_back({column, snowflake ? snowflake_type(cell(3), cell(5), cell(6)) : cell(4), false, nullable == "NO", false});
    }
}

static void forget_server(Connection &connection, const string &catalog) {
    for (auto table : {"spaces", "objects", "fields", "links"}) {
        auto result = connection.Query(string("DELETE FROM " POND_SERVERS ".main.") + table + " WHERE catalog=$1", Value(catalog));
        if (result->HasError()) result->ThrowError();
    }
}

bool pond_list_server(duckdb_connection conn, const char *alias, const char *secret, char *error, size_t size) {
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        auto &ctx = *connection.context;
        vector<string> spaces;
        vector<ServerObject> objects;
        string kind;
        bool each = false;
        const auto scan = [&] {
            spaces.clear();
            objects.clear();
            auto &catalog = Catalog::GetCatalog(ctx, Identifier(alias));
            kind = catalog.GetCatalogType();
            if (kind == "snowflake" || kind == "databricks") return;
            vector<reference<SchemaCatalogEntry>> found;
            // With a dataset of its own, this connection would still run the query.
            const auto dataset = catalog.GetDefaultSchema();
            if (each && dataset && *dataset != DEFAULT_SCHEMA) found.push_back(catalog.GetSchema(ctx, *dataset));
            else catalog.ScanSchemas(ctx, [&](SchemaCatalogEntry &entry) { found.push_back(entry); });
            for (auto &entry : found) {
                const auto schema = entry.get().name.GetIdentifierName();
                if (server_internal(schema)) continue;
                spaces.push_back(schema);
                entry.get().Scan(ctx, CatalogType::TABLE_ENTRY, [&](CatalogEntry &item) {
                    if (item.type == CatalogType::TABLE_ENTRY)
                        objects.push_back(describe_server(schema, item.Cast<TableCatalogEntry>()));
                });
            }
        };
        try {
            ctx.RunFunctionInTransaction(scan);
        } catch (...) {
            // Columns take one query, which needs the permission to run any.
            // Without it, look at each table. That is slower and always allowed.
            if (kind != "bigquery" || ctx.IsInterrupted()) throw;
            set_global(ctx, "bq_experimental_use_info_schema", Value::BOOLEAN(false));
            auto cleared = connection.Query("CALL bigquery_clear_cache()");
            if (cleared->HasError()) cleared->ThrowError();
            each = true;
            ctx.RunFunctionInTransaction(scan);
        }
        vector<ServerLink> links;
        if (kind == "snowflake" || kind == "databricks") {
            list_warehouse(connection, kind == "snowflake", alias, secret, warehouse_database(ctx, secret), spaces, objects);
        } else links = server_keys(connection, alias, kind, objects);
        connection.BeginTransaction();
        try {
            forget_server(connection, alias);
            Appender link(connection, POND_SERVERS, "main", "links");
            int64_t order = 0;
            for (const auto &item : links)
                link.AppendRow(Value(alias), Value(item.schema), Value(item.name), Value(item.label), Value(item.other_schema),
                               Value(item.other), Value(item.other_label), Value::BIGINT(order++));
            link.Close();
            Appender space(connection, POND_SERVERS, "main", "spaces");
            Appender object(connection, POND_SERVERS, "main", "objects");
            Appender field(connection, POND_SERVERS, "main", "fields");
            for (const auto &name : spaces) space.AppendRow(Value(alias), Value(name));
            for (const auto &item : objects) {
                object.AppendRow(Value(alias), Value(item.schema), Value(item.name));
                int64_t position = 0;
                for (const auto &column : item.fields)
                    field.AppendRow(Value(alias), Value(item.schema), Value(item.name), Value::BIGINT(position++), Value(column.label),
                                    Value(column.type), Value::BOOLEAN(column.pk), Value::BOOLEAN(column.required), Value::BOOLEAN(column.uq));
            }
            space.Close();
            object.Close();
            field.Close();
            connection.Commit();
        } catch (...) {
            connection.Rollback();
            throw;
        }
        return true;
    } catch (const std::exception &e) {
        std::snprintf(error, size, "%s", ErrorData(e).Message().c_str());
    } catch (...) {
        std::snprintf(error, size, "Could not list the tables.");
    }
    return false;
}

bool pond_forget_server(duckdb_connection conn, const char *alias) {
    try {
        forget_server(*reinterpret_cast<Connection *>(conn), alias);
        return true;
    } catch (...) {
        return false;
    }
}

bool pond_guard_client(duckdb_connection conn, duckdb_connection owner, const char *managed) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        auto &registry = ctx.registered_state;
        auto policy = owner ? reinterpret_cast<Connection *>(owner)->context->registered_state->Get<Grants>(grants_key)
                            : make_shared_ptr<Grants>();
        if (!policy) return false;
        if (!owner && managed) policy->managed = managed;
        registry->Insert(grants_key, policy);
        ClientData::Get(ctx).client_file_system = make_uniq<SessionFiles>(ctx, policy);
        return true;
    } catch (...) {
        return false;
    }
}

bool pond_search_catalogs(duckdb_connection conn, bool remember) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        auto state = ctx.registered_state->GetOrCreate<SearchCatalogs>("pondpilot.search");
        bool valid = true;
        ctx.RunFunctionInTransaction([&] {
            if (remember) {
                // A connector can DETACH and reconnect under the same alias
                // without passing through the local file registry. Never
                // retain a handle that would keep the connection alive.
                state->ids.clear();
                for (const auto &entry : ClientData::Get(ctx).catalog_search_path->GetSetPaths()) {
                    const auto &name = entry.GetCatalog();
                    if (name.empty() || name == "system" || name == "temp") continue;
                    auto db = Catalog::GetCatalogEntry(ctx, name);
                    state->ids[name] = db ? db->GetOid() : DConstants::INVALID_INDEX;
                }
            } else {
                for (const auto &entry : state->ids) {
                    auto db = Catalog::GetCatalogEntry(ctx, entry.first);
                    if (!db || db->GetOid() != entry.second) { valid = false; break; }
                }
            }
        });
        return valid;
    } catch (...) {
        return false;
    }
}

bool pond_allow(duckdb_connection conn, const PondReadGrant *paths, size_t count) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        auto &config = DBConfig::GetConfig(ctx);
        auto policy = ctx.registered_state->Get<Grants>(grants_key);
        if (!policy) return false;
        vector<string> files;
        std::unordered_map<string, PondFileId> sources;
        for (size_t i = 0; i < count; ++i) {
            auto name = config.SanitizeAllowedPath(paths[i].path);
            // Rebuilding the list for an unrelated grant must never promote
            // a changed local link target to an approved source.
            if (!FileSystem::IsRemoteFile(name) && !pond_same_path(paths[i].path, name.c_str())) continue;
            files.emplace_back(name);
            sources.emplace(std::move(name), paths[i].id);
        }
        if (!policy->managed.empty()) {
            for (auto suffix : {"", ".wal", ".wal.checkpoint", ".wal.recovery"})
                files.emplace_back(policy->managed + suffix);
        }
        std::lock_guard<std::mutex> guard(policy->mutex);
        config.SetAllowedPaths(files);
        policy->paths.swap(sources);
        return true;
    } catch (...) {
        return false;
    }
}

static const char *raw(const Identifier &name) {
    return name.GetIdentifierName().c_str();
}

// Persist ownership in the original CREATE, including its WAL record. A SQL
// COMMENT is user-editable and cannot identify which views we may remove.
bool pond_create_file_view(duckdb_connection conn, const char *sql, duckdb_result *out) {
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        auto statements = connection.ExtractStatements(sql);
        if (statements.size() != 1 || statements[0]->type != StatementType::CREATE_STATEMENT) return false;
        auto &info = *statements[0]->Cast<CreateStatement>().info;
        const auto &name = info.GetQualifiedName();
        if (info.type != CatalogType::VIEW_ENTRY || info.on_conflict != OnCreateConflict::ERROR_ON_CONFLICT ||
            name.Catalog() != "pondpilot" || name.Schema() != "main") return false;
        info.tags.insert(POND_FILE_VIEW_TAG, name.Name().GetIdentifierName());
        return DuckDBTranslateResult(connection.Query(std::move(statements[0])), out) == DuckDBSuccess;
    } catch (...) {
        return false;
    }
}

static PondKind classify(const SQLStatement &statement, PondStatement &out) {
    switch (statement.type) {
    case StatementType::SELECT_STATEMENT:
        return POND_SELECT;
    case StatementType::MULTI_STATEMENT: {
        // DuckDB expands a dynamic PIVOT into private enum definitions plus
        // the final SELECT or CREATE AS. Explicit batches are separate extracted statements.
        const auto &parts = statement.Cast<MultiStatement>().statements;
        if (parts.empty()) return POND_INVALID;
        for (size_t i = 0; i + 1 < parts.size(); i++) {
            if (parts[i]->type != StatementType::CREATE_STATEMENT) return POND_INVALID;
            const auto &create = *parts[i]->Cast<CreateStatement>().info;
            if (!create.temporary || create.type != CatalogType::TYPE_ENTRY) return POND_INVALID;
        }
        auto last = classify(*parts.back(), out);
        return last == POND_SELECT || last == POND_DDL ? last : POND_INVALID;
    }
    case StatementType::EXPLAIN_STATEMENT: {
        auto nested = classify(*statement.Cast<ExplainStatement>().stmt, out);
        return (nested == POND_SELECT || nested == POND_WRITE) ? POND_DISPLAY : POND_INVALID;
    }
    case StatementType::CALL_STATEMENT: {
        const auto &function = *statement.Cast<CallStatement>().function;
        if (function.GetExpressionClass() != ExpressionClass::FUNCTION) return POND_INVALID;
        const auto &name = function.Cast<FunctionExpression>().FunctionName();
        if (name == "force_checkpoint") return POND_INVALID;
        return name == "checkpoint" ? POND_CHECKPOINT : POND_DISPLAY;
    }
    case StatementType::SET_STATEMENT: {
        const auto &setting = statement.Cast<SetStatement>();
        if (setting.scope == SetScope::GLOBAL) return POND_INVALID;
        out.session_local = setting.scope == SetScope::VARIABLE ||
                            (setting.name != "schema" && setting.name != "search_path");
        return setting.scope != SetScope::VARIABLE && setting.name == "schema" ? POND_USE : POND_SESSION;
    }
    case StatementType::VARIABLE_SET_STATEMENT:
        out.session_local = true;
        return POND_SESSION;
    case StatementType::INSERT_STATEMENT:
    case StatementType::UPDATE_STATEMENT:
    case StatementType::DELETE_STATEMENT:
        return POND_WRITE;
    case StatementType::CREATE_STATEMENT: {
        const auto &create = *statement.Cast<CreateStatement>().info;
        if (create.type == CatalogType::SECRET_ENTRY || create.type == CatalogType::DATABASE_ENTRY)
            return POND_INVALID;
        out.session_local = create.temporary;
        out.name = raw(create.GetQualifiedName().Name());
        return POND_DDL;
    }
    case StatementType::ALTER_STATEMENT: {
        const auto &alter = *statement.Cast<AlterStatement>().info;
        if (alter.type == AlterType::ALTER_DATABASE) return POND_INVALID;
        if (alter.type == AlterType::ALTER_VIEW &&
            static_cast<const AlterViewInfo &>(alter).alter_view_type == AlterViewType::RENAME_VIEW)
            out.rename_to = raw(static_cast<const RenameViewInfo &>(alter).new_view_name);
        if (alter.type == AlterType::ALTER_TABLE &&
            static_cast<const AlterTableInfo &>(alter).alter_table_type == AlterTableType::RENAME_TABLE)
            out.rename_to = raw(static_cast<const RenameTableInfo &>(alter).new_table_name);
        out.name = raw(alter.GetQualifiedName().Name());
        if (alter.type == AlterType::SET_COMMENT || alter.type == AlterType::SET_COLUMN_COMMENT)
            return POND_COMMENT;
        return POND_DDL;
    }
    case StatementType::DROP_STATEMENT: {
        const auto &drop = *statement.Cast<DropStatement>().info;
        if (drop.type == CatalogType::SECRET_ENTRY || drop.type == CatalogType::DATABASE_ENTRY)
            return POND_INVALID;
        out.name = raw(drop.GetQualifiedName().Name());
        return POND_DDL;
    }
    case StatementType::ATTACH_STATEMENT: {
        const auto &info = *statement.Cast<AttachStatement>().info;
        if (info.external_resource || !info.parsed_options.empty() || !info.parsed_path ||
            info.name.GetIdentifierName().find_first_of("\r\n\t") != string::npos ||
            info.on_conflict != OnCreateConflict::ERROR_ON_CONFLICT ||
            info.parsed_path->GetExpressionClass() != ExpressionClass::CONSTANT)
            return POND_INVALID;
        const auto &path = info.parsed_path->Cast<ConstantExpression>().GetLiteral();
        if (path.kind != LiteralKind::STRING || path.text.find('\0') != string::npos) return POND_INVALID;
        if (path.text == ":memory:") {
            if (!info.options.empty()) return POND_INVALID;
        } else {
            auto read = info.options.find("read_only");
            if (info.options.size() != 1 || read == info.options.end() || read->second.IsNull() ||
                read->second.type().id() != LogicalTypeId::BOOLEAN || !read->second.GetValue<bool>())
                return POND_INVALID;
        }
        out.path = path.text.c_str();
        out.name = raw(info.name);
        return POND_ATTACH;
    }
    case StatementType::DETACH_STATEMENT:
        out.name = raw(statement.Cast<DetachStatement>().info->name);
        return POND_DETACH;
    case StatementType::ANALYZE_STATEMENT:
    case StatementType::VACUUM_STATEMENT:
        return POND_UTILITY;
    default:
        return POND_INVALID;
    }
}

PondStatement pond_statement(duckdb_extracted_statements extracted, uint64_t index) {
    try {
        auto &statements = reinterpret_cast<ExtractStatementsWrapper *>(extracted)->statements;
        if (index >= statements.size() || !statements[index]) return {};
        auto &stmt = *statements[index];
        PondStatement out{};
        out.text = stmt.query.c_str();
        out.kind = classify(stmt, out);
        bool first = true;
        using T = SimplifiedTokenType;
        for (const auto &token : Parser::Tokenize(stmt.query)) {
            if (token.type == T::SIMPLIFIED_TOKEN_COMMENT) continue;
            if (first) { out.first_token = token.start; first = false; }
            if (token.type != T::SIMPLIFIED_TOKEN_IDENTIFIER && token.type != T::SIMPLIFIED_TOKEN_KEYWORD)
                continue;
            // Keep cross-session diagnostic data and credential metadata out of
            // user queries. DuckDB's own secret masking is also kept enabled.
            auto start = token.start;
            if (stmt.query.at(start) == '"') start++;
            auto end = stmt.query.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_", start);
            Identifier word(stmt.query.substr(start, end - start));
            if (word == "duckdb_secrets" || word == "which_secret" || word == "duckdb_live_query_metrics" ||
                word == "iceberg_load_table_response" || word == "quack_serve" || word == "quack_stop" ||
                word == "duckdb_logs" || word == "duckdb_logs_parsed" || word == "enable_logging" ||
                word == "disable_logging" || word == "get_md_token" || word == "print_md_token" ||
                word == "md_access_tokens") out.kind = POND_INVALID;
            // CHECKPOINT and CALL checkpoint() tell the other tabs. A SELECT
            // of the function would not. A column can have the same name.
            auto next = end == string::npos ? end : stmt.query.find_first_not_of("\" \t\r\n", end);
            if (out.kind != POND_CHECKPOINT && next != string::npos && stmt.query[next] == '(' &&
                (word == "checkpoint" || word == "force_checkpoint")) out.kind = POND_INVALID;
        }
        return out;
    } catch (...) {
        return {};
    }
}

// Functions that change something, although a SELECT calls them.
static bool changes_data(const string &word) {
    static const char *const reads[] = {"ducklake_snapshots", "ducklake_current_snapshot", "ducklake_last_committed_snapshot",
        "ducklake_table_info", "ducklake_table_insertions", "ducklake_table_deletions", "ducklake_table_changes",
        "ducklake_list_files", "ducklake_options", "ducklake_settings"};
    const auto name = StringUtil::Lower(word);
    if (name == "nextval" || name == "setval") return true;
    if (StringUtil::EndsWith(name, "_execute") || StringUtil::EndsWith(name, "_attach")) return true;
    return StringUtil::StartsWith(name, "ducklake_") &&
           std::none_of(std::begin(reads), std::end(reads), [&](const char *known) { return name == known; });
}

// Looks at every function that the statement names, also inside of subqueries.
static bool names_change(QueryNode &node);

static bool names_change(ParsedExpression &expr) {
    if (expr.GetExpressionClass() == ExpressionClass::FUNCTION &&
        changes_data(expr.Cast<FunctionExpression>().FunctionName().GetIdentifierName())) return true;
    if (expr.GetExpressionClass() == ExpressionClass::SUBQUERY &&
        names_change(*expr.Cast<SubqueryExpression>().SubqueryMutable()->node)) return true;
    bool found = false;
    ParsedExpressionIterator::EnumerateChildren(expr, [&](ParsedExpression &child) { found = found || names_change(child); });
    return found;
}

static bool names_change(QueryNode &node) {
    bool found = false;
    ParsedExpressionIterator::EnumerateQueryNodeChildren(node, [&](unique_ptr<ParsedExpression> &child) {
        found = found || (child && names_change(*child));
    });
    for (auto &part : node.cte_map.map) found = found || (part.second->query_node && names_change(*part.second->query_node));
    return found;
}

// One statement that only reads. A WITH can hold a DELETE, but only at the top.
bool pond_statement_reads(duckdb_connection conn, const char *sql) {
    try {
        const auto statements = reinterpret_cast<Connection *>(conn)->ExtractStatements(sql);
        if (statements.size() != 1 || statements[0]->type != StatementType::SELECT_STATEMENT) return false;
        auto &select = *statements[0]->Cast<SelectStatement>().node;
        for (const auto &part : select.cte_map.map) {
            const auto &node = part.second->query_node;
            if (!node) return false;
            switch (node->type) {
            case QueryNodeType::SELECT_NODE:
            case QueryNodeType::SET_OPERATION_NODE:
            case QueryNodeType::RECURSIVE_CTE_NODE:
            case QueryNodeType::CTE_NODE: break;
            default: return false;
            }
        }
        return !names_change(select);
    } catch (...) {
        return false;
    }
}

// A syntax error makes duckdb_extract_statements discard every statement.
// On that error path only, locate the failing statement by parsing each
// token-delimited span. No statement is bound or executed here.
bool pond_parse_error_location(duckdb_connection conn, const char *sql, uint64_t *statement, PondLocation *location) {
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        string text(sql);
        size_t first = string::npos, end = text.size();
        uint64_t index = 0;
        for (const auto &token : Parser::Tokenize(text)) {
            if (token.type == SimplifiedTokenType::SIMPLIFIED_TOKEN_COMMENT) continue;
            if (token.type != SimplifiedTokenType::SIMPLIFIED_TOKEN_OPERATOR || text.at(token.start) != ';') {
                if (first == string::npos) first = token.start;
                continue;
            }
            if (first == string::npos) continue;
            try { connection.ExtractStatements(text.substr(first, token.start - first + 1)); }
            catch (const std::exception &) { end = token.start; break; }
            index++;
            first = string::npos;
        }
        if (first == string::npos) return false;
        *statement = index;
        location->line = 1 + std::count(text.begin(), text.begin() + first, '\n');
        location->start = first;
        location->end = end;
        return true;
    } catch (...) {
        return false;
    }
}

uint64_t pond_stream_limit(duckdb_connection conn, uint64_t bytes) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        auto &size = ClientConfig::GetConfig(ctx).max_streaming_buffer_size;
        const auto before = size;
        size = bytes ? bytes : std::clamp<idx_t>(BufferManager::GetBufferManager(ctx).GetMaxMemory() / 64, 10ULL << 20, 64ULL << 20);
        return before;
    } catch (...) {
        return 0;
    }
}

bool pond_stream(duckdb_connection conn, const char *sql, duckdb_result *out) {
    try {
        auto result = reinterpret_cast<Connection *>(conn)->Submit(sql);
        if (result->HasError()) return DuckDBTranslateResult(std::move(result), out) == DuckDBSuccess;
        auto stream = make_uniq<QueryResultStream<>>(std::move(result));
        return DuckDBTranslateStreamResult(std::move(stream), out) == DuckDBSuccess;
    } catch (...) {
        return false;
    }
}

// The table function is registered on the database, but each bound scan gets
// an immutable snapshot belonging to its calling connection. DuckDB's buffer
// manager can evict chunks to the workspace spill directory under pressure.
namespace {
constexpr auto snapshot_key = "pondpilot.result";
constexpr auto found_key = "pondpilot.found";

struct Snapshot : ClientContextState {
    vector<Identifier> names;
    shared_ptr<ColumnDataCollection> values;
};

struct SnapshotBind : FunctionData {
    shared_ptr<ColumnDataCollection> values;
    explicit SnapshotBind(shared_ptr<ColumnDataCollection> data) : values(std::move(data)) {}
    unique_ptr<FunctionData> Copy() const override { return make_uniq<SnapshotBind>(values); }
    bool Equals(const FunctionData &other) const override {
        return other.Cast<SnapshotBind>().values == values;
    }
    bool SupportStatementCache() const override { return false; }
};

// Results can have millions of rows. Read them on all threads and only the
// columns that a query needs, like a table. The batches keep the row order.
struct SnapshotScan : GlobalTableFunctionState {
    struct Entry { idx_t chunk, segment, row; };
    static constexpr idx_t BATCH = 60;
    ColumnDataParallelScanState state;
    vector<Entry> entries;
    // Where each column of the output comes from. Row numbers aren't stored.
    vector<optional_idx> sources;
    std::atomic<idx_t> next {0};
    idx_t MaxThreads() const override { return entries.size() / BATCH + 1; }
};

struct SnapshotReader : LocalTableFunctionState {
    ColumnDataLocalScanState state;
    DataChunk data;
    idx_t batch = 0, at = 0, end = 0;
};

unique_ptr<FunctionData> bind_state(ClientContext &ctx, const char *key, vector<LogicalType> &types, vector<Identifier> &names) {
    auto snapshot = ctx.registered_state->Get<Snapshot>(key);
    if (!snapshot || !snapshot->values) throw InvalidInputException("This session has no result.");
    types = snapshot->values->Types();
    names = snapshot->names;
    QueryResult::DeduplicateColumns(names);
    return make_uniq<SnapshotBind>(snapshot->values);
}

unique_ptr<FunctionData> bind_result(ClientContext &ctx, TableFunctionBindInput &,
                                     vector<LogicalType> &types, vector<Identifier> &names) {
    return bind_state(ctx, snapshot_key, types, names);
}

unique_ptr<FunctionData> bind_found(ClientContext &ctx, TableFunctionBindInput &,
                                    vector<LogicalType> &types, vector<Identifier> &names) {
    return bind_state(ctx, found_key, types, names);
}

unique_ptr<GlobalTableFunctionState> init_result(ClientContext &, TableFunctionInitInput &input) {
    auto scan = make_uniq<SnapshotScan>();
    const auto &values = *input.bind_data->Cast<SnapshotBind>().values;
    vector<column_t> stored;
    for (auto id : input.column_ids) {
        if (IsVirtualColumn(id)) { scan->sources.emplace_back(); continue; }
        scan->sources.emplace_back(stored.size());
        stored.push_back(id);
    }
    values.InitializeScan(scan->state, std::move(stored));
    scan->entries.reserve(values.ChunkCount());
    SnapshotScan::Entry e;
    while (values.NextScanIndex(scan->state.scan_state, e.chunk, e.segment, e.row)) scan->entries.push_back(e);
    return std::move(scan);
}

unique_ptr<LocalTableFunctionState> init_reader(ExecutionContext &, TableFunctionInitInput &input,
                                                GlobalTableFunctionState *global) {
    auto reader = make_uniq<SnapshotReader>();
    auto &scan = global->Cast<SnapshotScan>().state.scan_state;
    if (!scan.column_ids.empty()) input.bind_data->Cast<SnapshotBind>().values->InitializeScanChunk(scan, reader->data);
    return std::move(reader);
}

void read_result(ClientContext &, TableFunctionInput &input, DataChunk &out) {
    auto &scan = input.global_state->Cast<SnapshotScan>();
    auto &reader = input.local_state->Cast<SnapshotReader>();
    const auto &values = *input.bind_data->Cast<SnapshotBind>().values;
    if (reader.at == reader.end) {
        reader.batch = scan.next.fetch_add(1);
        reader.at = std::min<idx_t>(reader.batch * SnapshotScan::BATCH, scan.entries.size());
        reader.end = std::min<idx_t>(reader.at + SnapshotScan::BATCH, scan.entries.size());
        if (reader.at == reader.end) return;
    }
    const auto &e = scan.entries[reader.at++];
    const idx_t count = values.GetSegments()[e.segment]->chunk_data[e.chunk].count;
    if (reader.data.ColumnCount()) {
        reader.data.Reset();
        values.ScanAtIndex(scan.state, reader.state, reader.data, e.chunk, e.segment, e.row);
    }
    for (idx_t i = 0; i < scan.sources.size(); i++) {
        if (scan.sources[i].IsValid()) out.data[i].Reference(reader.data.data[scan.sources[i].GetIndex()]);
        else if (out.data[i].GetType().id() == LogicalTypeId::BIGINT) out.data[i].Sequence(NumericCast<int64_t>(e.row), 1, count);
    }
    out.SetChildCardinality(count);
}

OperatorPartitionData result_batch(ClientContext &, TableFunctionGetPartitionInput &input) {
    if (input.partition_info.RequiresPartitionColumns()) throw InternalException("A result has no partitions.");
    return OperatorPartitionData(input.local_state->Cast<SnapshotReader>().batch);
}

unique_ptr<NodeStatistics> result_size(ClientContext &, const FunctionData *data) {
    const auto count = data->Cast<SnapshotBind>().values->Count();
    return make_uniq<NodeStatistics>(count, count);
}

virtual_column_map_t result_numbers(ClientContext &, optional_ptr<FunctionData>) {
    virtual_column_map_t columns;
    columns.emplace(COLUMN_IDENTIFIER_ROW_ID, TableColumn(Identifier("rowid"), LogicalType::BIGINT));
    columns.emplace(COLUMN_IDENTIFIER_EMPTY, TableColumn(Identifier(""), LogicalType::BOOLEAN));
    return columns;
}

// Fetches rows by their numbers and in that order, for a page of a result.
struct RowsBind : SnapshotBind {
    vector<idx_t> rows;
    RowsBind(shared_ptr<ColumnDataCollection> data, vector<idx_t> list) : SnapshotBind(std::move(data)), rows(std::move(list)) {}
    unique_ptr<FunctionData> Copy() const override { return make_uniq<RowsBind>(values, rows); }
    bool Equals(const FunctionData &other) const override {
        return SnapshotBind::Equals(other) && other.Cast<RowsBind>().rows == rows;
    }
};

struct RowsScan : GlobalTableFunctionState {
    ColumnDataScanState state;
    DataChunk data;
    idx_t at = 0;
};

unique_ptr<FunctionData> bind_rows(ClientContext &ctx, TableFunctionBindInput &input,
                                   vector<LogicalType> &types, vector<Identifier> &names) {
    auto bound = bind_result(ctx, input, types, names);
    auto &values = bound->Cast<SnapshotBind>().values;
    vector<idx_t> rows;
    if (!input.inputs[0].IsNull()) {
        for (const auto &value : ListValue::GetChildren(input.inputs[0])) {
            const auto row = value.GetValue<int64_t>();
            if (row >= 0 && NumericCast<idx_t>(row) < values->Count()) rows.push_back(NumericCast<idx_t>(row));
        }
    }
    return make_uniq<RowsBind>(values, std::move(rows));
}

unique_ptr<GlobalTableFunctionState> init_rows(ClientContext &, TableFunctionInitInput &input) {
    auto scan = make_uniq<RowsScan>();
    const auto &values = *input.bind_data->Cast<RowsBind>().values;
    values.InitializeScan(scan->state);
    values.InitializeScanChunk(scan->state, scan->data);
    return std::move(scan);
}

void read_rows(ClientContext &, TableFunctionInput &input, DataChunk &out) {
    auto &scan = input.global_state->Cast<RowsScan>();
    const auto &bound = input.bind_data->Cast<RowsBind>();
    idx_t count = 0;
    while (scan.at < bound.rows.size() && count < STANDARD_VECTOR_SIZE) {
        const auto row = bound.rows[scan.at];
        const bool loaded = scan.data.size() && row >= scan.state.current_row_index && row < scan.state.next_row_index;
        if (!loaded && !bound.values->Seek(row, scan.state, scan.data)) throw InternalException("A row of the result is missing.");
        // Take neighbours together.
        const auto first = row - scan.state.current_row_index;
        idx_t n = 1;
        while (scan.at + n < bound.rows.size() && count + n < STANDARD_VECTOR_SIZE &&
               bound.rows[scan.at + n] == row + n && row + n < scan.state.next_row_index) n++;
        for (idx_t col = 0; col < out.ColumnCount(); col++)
            VectorOperations::Copy(scan.data.data[col], out.data[col], first + n, first, count);
        count += n;
        scan.at += n;
    }
    out.SetChildCardinality(count);
}
}

bool pond_add_snapshot_scan(duckdb_connection conn) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        for (auto found : {false, true}) {
            TableFunction fn(found ? "pond_found" : "pond_snapshot", {}, read_result, found ? bind_found : bind_result,
                             init_result, init_reader);
            fn.projection_pushdown = true;
            fn.cardinality = result_size;
            fn.get_partition_data = result_batch;
            fn.get_virtual_columns = result_numbers;
            CreateTableFunctionInfo info(std::move(fn));
            ctx.RegisterFunction(info);
        }
        TableFunction rows("pond_snapshot_rows", {LogicalType::LIST(LogicalType::BIGINT)}, read_rows, bind_rows, init_rows);
        CreateTableFunctionInfo info(std::move(rows));
        ctx.RegisterFunction(info);
        return true;
    } catch (...) {
        return false;
    }
}

void pond_forget_found(duckdb_connection conn) {
    try {
        reinterpret_cast<Connection *>(conn)->context->registered_state->Remove(found_key);
    } catch (...) {
        // Like the result, the connection also releases this.
    }
}

void pond_forget_snapshot(duckdb_connection conn) {
    try {
        reinterpret_cast<Connection *>(conn)->context->registered_state->Remove(snapshot_key);
    } catch (...) {
        // The connection itself also owns and releases this state.
    }
}

// DuckDB takes up to 80% of the machine by default, which suits a server. A
// desktop app shares it. Larger work spills to disk.
uint64_t pond_memory_goal(void) {
    const auto machine = FileSystem::GetAvailableMemory();
    return std::clamp<uint64_t>(machine.IsValid() ? machine.GetIndex() / 4 : 0, 2ULL << 30, 8ULL << 30);
}

bool pond_limit_memory(duckdb_connection conn) {
    try {
        auto &buffers = BufferManager::GetBufferManager(*reinterpret_cast<Connection *>(conn)->context);
        // DuckDB also respects a container's limit, which may be lower.
        if (pond_memory_goal() < buffers.GetMaxMemory()) buffers.SetMemoryLimit(pond_memory_goal());
        return true;
    } catch (...) {
        return false;
    }
}

uint64_t pond_cached_bytes(duckdb_connection conn) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        uint64_t bytes = 0;
        for (const auto &use : BufferManager::GetBufferManager(ctx).GetMemoryUsageInfo()) {
            if (use.tag == MemoryTag::BASE_TABLE || use.tag == MemoryTag::PARQUET_READER ||
                use.tag == MemoryTag::EXTERNAL_FILE_CACHE) bytes += use.size;
        }
        return bytes;
    } catch (...) {
        return 0;
    }
}

namespace {
// The pool only offers to purge every queue, which would also write results
// to disk. File blocks have the first queue to themselves.
struct Pool : BufferPool {
    static void drop_blocks(BufferPool &pool) {
        constexpr auto now = NumericLimits<int64_t>::Maximum();
        (pool.*(&Pool::PurgeAgedBlocksInternal))(*(pool.*(&Pool::queues)).front(), 0, now, now);
    }
};
}

void pond_drop_cache(duckdb_connection conn) {
    try {
        auto &ctx = *reinterpret_cast<Connection *>(conn)->context;
        Pool::drop_blocks(BufferManager::GetBufferManager(ctx).GetBufferPool());
        // The allocator keeps freed blocks for reuse unless told how much to return.
        BlockAllocator::Get(*ctx.db).FlushAll(pond_memory_goal());
        Allocator::FlushAll();
    } catch (...) {
        // The cache is only an optimization, and DuckDB still bounds it.
    }
}

// The UI may read this structure only after the worker publishes a nonzero
// row count. The owner can release the text after copying it into the grid.
// Bound the preview independently from the actual, fully typed snapshot.
struct PondPreview {
    explicit PondPreview(uint64_t visible) : visible(visible) {}
    const uint64_t visible;
    std::mutex mutex;
    std::condition_variable next;
    bool resumed = false;
    std::atomic<uint64_t> count{0};
    vector<string> names, types;
    vector<std::optional<string>> cells;
    idx_t rows = 0;
};

PondPreview *pond_preview_new(uint64_t visible) {
    try { return new PondPreview(visible); }
    catch (...) { return nullptr; }
}

void pond_preview_resume(PondPreview *p, bool consumed) {
    if (!p) return;
    // Only the reader frees published cells. An early wait, cancellation
    // or shutdown can signal the producer even before its first Fetch.
    if (consumed && p->count.load()) vector<std::optional<string>>().swap(p->cells);
    {
        std::lock_guard<std::mutex> lock(p->mutex);
        p->resumed = true;
    }
    p->next.notify_one();
}

void pond_preview_free(PondPreview *p) { delete p; }

uint64_t pond_partial_count(PondPreview *p, uint32_t kind) {
    if (!p) return 0;
    switch (kind) {
    case 14: return p->count.load();
    case 1: case 6: return p->names.size();
    case 2: return p->rows;
    default: return 0;
    }
}

const char *pond_partial_value(PondPreview *p, uint32_t kind, uint64_t row, uint64_t col, size_t *len) {
    if (!p || col >= p->names.size()) return nullptr;
    const string *value = nullptr;
    if (kind == 1) value = &p->names[col];
    else if (kind == 6) value = &p->types[col];
    else if (kind == 2 && row < p->rows && !p->cells.empty()) {
        const auto &cell = p->cells[row * p->names.size() + col];
        if (cell) value = &*cell;
    }
    if (!value) return nullptr;
    *len = value->size();
    return value->c_str();
}

static string prefix(const char *data, size_t length) {
    if (length <= 256) return string(data, length);
    size_t n = 256;
    while (n && (data[n] & 0xc0) == 0x80) n--;
    return string(data, n);
}

// Returns whether the preview has all of the rows it can take.
static bool first_rows(ClientContext &ctx, PondPreview &p, DataChunk &chunk, idx_t limit) {
    const uint64_t max_rows = std::max<uint64_t>(1, 16384 / std::max<size_t>(1, p.names.size()));
    const auto most = std::min<idx_t>({limit, 128, max_rows});
    const auto rows = std::min<idx_t>(chunk.size(), most - p.rows);
    p.rows += rows;
    p.cells.reserve(p.rows * p.names.size());
    chunk.Flatten();
    const auto json = LogicalType::JSON();
    for (idx_t row = 0; row < rows; ++row) {
        for (idx_t col = 0; col < p.names.size(); ++col) {
            auto &v = chunk.data[col];
            if (FlatVector::IsNull(v, row)) {
                p.cells.emplace_back(std::nullopt);
            } else if (v.GetType().id() == LogicalTypeId::VARCHAR) {
                auto &s = FlatVector::GetData<string_t>(v)[row];
                p.cells.emplace_back(prefix(s.GetData(), s.GetSize()));
            } else {
                // Use the same session casts as page_cells. Value::ToString()
                // alone uses UTC and DuckDB literals for nested values.
                auto value = chunk.GetValue(col, row);
                auto type = v.GetType().id();
                if (type == LogicalTypeId::LIST || type == LogicalTypeId::ARRAY ||
                    type == LogicalTypeId::STRUCT || type == LogicalTypeId::MAP || type == LogicalTypeId::UNION)
                    value = value.CastAs(ctx, json);
                else if (type == LogicalTypeId::TIMESTAMP_TZ || type == LogicalTypeId::TIMESTAMP_TZ_NS)
                    value = value.CastAs(ctx, LogicalType::VARCHAR);
                auto text = value.ToString();
                p.cells.emplace_back(prefix(text.data(), text.size()));
            }
        }
    }
    return p.rows == most;
}

// Hand off the first page and wait until the reader has copied it.
static void publish(PondPreview &p, idx_t count) {
    p.count.store(count);
    if (!p.visible) return;
    std::unique_lock<std::mutex> lock(p.mutex);
    p.next.wait(lock, [&] { return p.resumed; });
}

// Snapshots up to this size stay in memory and never change. A larger result
// is only copied when running its query again would cost more than the copy.
constexpr idx_t LIVE_ROWS = 1000000;
constexpr idx_t LIVE_BYTES = 128 * 1024 * 1024;
// Small results never pay for a second look at their plan.
constexpr idx_t LIVE_PROBE = 8 * STANDARD_VECTOR_SIZE;

struct LivePlan {
    bool direct = true, filtered = false, sorted = false;
    idx_t scans = 0, rows = 0;
    vector<Identifier> names;
    optional_ptr<TableCatalogEntry> table;
};

// Scans, filters, projections, a sort and a limit can produce any page on
// demand. Joins, aggregates and the like do all their work before the first
// row, and functions such as random() or now() would change between pages.
static void inspect_plan(ClientContext &ctx, LogicalOperator &op, LivePlan &plan) {
    switch (op.type) {
    case LogicalOperatorType::LOGICAL_FILTER: plan.filtered = true; break;
    case LogicalOperatorType::LOGICAL_ORDER_BY: plan.sorted = true; break;
    case LogicalOperatorType::LOGICAL_LIMIT: plan.filtered = true; break;
    case LogicalOperatorType::LOGICAL_PROJECTION: break;
    case LogicalOperatorType::LOGICAL_GET: {
        auto &get = op.Cast<LogicalGet>();
        const auto &name = get.function.GetName();
        plan.table = get.GetTable();
        bool file = name == "read_parquet" || name == "parquet_scan" || name == "read_csv" ||
                    name == "read_csv_auto" || name == "read_json" || name == "read_json_auto" ||
                    name == "read_ndjson" || name == "read_ndjson_auto";
        if (plan.table ? !plan.table->IsDuckTable() : !file) plan.direct = false;
        else plan.rows = get.EstimateCardinality(ctx);
        plan.scans++;
        break;
    }
    default: plan.direct = false;
    }
    LogicalOperatorVisitor::EnumerateExpressions(op, [&](unique_ptr<Expression> *expr) {
        const auto &e = **expr;
        if (e.IsVolatile() || !e.IsConsistent() || e.RequiresRebind()) plan.direct = false;
    });
    for (auto &child : op.children) {
        if (plan.direct) inspect_plan(ctx, *child, plan);
    }
}

// The plan also has what macros, views and query('...') stand for.
static bool plan_changes(LogicalOperator &op) {
    if (op.type == LogicalOperatorType::LOGICAL_GET &&
        changes_data(op.Cast<LogicalGet>().function.GetName().GetIdentifierName())) return true;
    bool found = false;
    std::function<void(Expression &)> look = [&](Expression &expr) {
        if (expr.GetExpressionClass() == ExpressionClass::BOUND_FUNCTION &&
            changes_data(expr.Cast<BoundFunctionExpression>().Function().GetName().GetIdentifierName())) found = true;
        ExpressionIterator::EnumerateChildren(expr, [&](Expression &child) { look(child); });
    };
    LogicalOperatorVisitor::EnumerateExpressions(op, [&](unique_ptr<Expression> *expr) { look(**expr); });
    for (auto &child : op.children) found = found || plan_changes(*child);
    return found;
}

static bool plans(duckdb_connection conn, const char *sql, char *error, size_t size, bool strict) {
    bool changes = false;
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        auto &ctx = *connection.context;
        auto statements = connection.ExtractStatements(sql);
        ctx.RunFunctionInTransaction([&] {
            Planner planner(ctx);
            planner.CreatePlan(std::move(statements[0]));
            changes = plan_changes(*planner.plan);
        });
    } catch (const std::exception &e) {
        // Otherwise, running the query reports what is wrong with it.
        if (strict) std::snprintf(error, size, "%s", ErrorData(e).Message().c_str());
        if (strict) return false;
    } catch (...) {
        if (strict) std::snprintf(error, size, "DuckDB cannot read this query.");
        if (strict) return false;
    }
    if (changes) std::snprintf(error, size, "%s", POND_ONLY_READS);
    return !changes;
}

bool pond_statement_harmless(duckdb_connection conn, const char *sql, char *error, size_t size) {
    return plans(conn, sql, error, size, false);
}

bool pond_statement_plans(duckdb_connection conn, const char *sql, char *error, size_t size) {
    return plans(conn, sql, error, size, true);
}

// A step of a PRQL query runs while somebody moves the cursor. So it has to
// give the same rows each time, and read nothing over the network.
static bool follows(ClientContext &ctx, LogicalOperator &op) {
    if (op.type == LogicalOperatorType::LOGICAL_GET) {
        static const char *const local[] = {"range", "generate_series", "unnest", "repeat", "repeat_row", "json_each",
            "json_tree", "read_parquet", "parquet_scan", "read_csv", "read_csv_auto", "read_json", "read_json_auto",
            "read_ndjson", "read_ndjson_auto", "read_json_objects", "read_ndjson_objects", "read_xlsx", "read_stat",
            "read_avro", "sqlite_scan", "pandas_scan"};
        auto &get = op.Cast<LogicalGet>();
        if (const auto table = get.GetTable()) {
            auto &catalog = Catalog::GetCatalog(ctx, table->ParentCatalog().GetName());
            const auto type = catalog.GetCatalogType();
            if (type != "duckdb" && type != "sqlite") return false;
            if (!catalog.InMemory() && FileSystem::IsRemoteFile(catalog.GetDBPath())) return false;
        } else {
            const auto name = get.function.GetName().GetIdentifierName();
            if (std::none_of(std::begin(local), std::end(local), [&](const char *known) { return name == known; })) return false;
            for (const auto &value : get.parameters) {
                const auto text = value.ToString();
                if (text.find("://") != string::npos) return false;
            }
        }
    }
    bool same = true;
    LogicalOperatorVisitor::EnumerateExpressions(op, [&](unique_ptr<Expression> *expr) {
        if ((*expr)->IsVolatile()) same = false;
    });
    for (auto &child : op.children) if (!same || !follows(ctx, *child)) return false;
    return same;
}

bool pond_statement_follows(duckdb_connection conn, const char *sql, char *error, size_t size) {
    const char *refused = POND_NOT_FOLLOWED;
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        auto &ctx = *connection.context;
        auto statements = connection.ExtractStatements(sql);
        bool ok = false;
        ctx.RunFunctionInTransaction([&] {
            Planner planner(ctx);
            planner.CreatePlan(std::move(statements[0]));
            ok = follows(ctx, *planner.plan);
        });
        if (ok) return true;
        std::snprintf(error, size, "%s", refused);
    } catch (const std::exception &e) {
        std::snprintf(error, size, "%s", ErrorData(e).Message().c_str());
    } catch (...) {
        std::snprintf(error, size, "%s", refused);
    }
    return false;
}

// Equal sort keys can change places between two pages. End every sort with
// the row number of a table, or with all of the columns for other sources.
static bool live_query(Connection &connection, const char *sql, PondLive &live, LivePlan &plan) {
    auto &ctx = *connection.context;
    auto statements = connection.ExtractStatements(sql);
    if (statements.size() != 1 || statements[0]->type != StatementType::SELECT_STATEMENT) return false;
    ctx.RunFunctionInTransaction([&] {
        Planner planner(ctx);
        planner.CreatePlan(statements[0]->Copy());
        inspect_plan(ctx, *planner.plan, plan);
        plan.names = planner.names;
    });
    if (!plan.direct || plan.scans != 1) return false;
    auto &node = *statements[0]->Cast<SelectStatement>().node;
    if (node.type != QueryNodeType::SELECT_NODE) return !plan.sorted;
    auto &select = node.Cast<SelectNode>();
    // A view reads the same table, but hides its row numbers. A column of the
    // result with one of these names would take the place of the row number.
    bool taken = false;
    for (auto &name : plan.names) {
        const auto text = name.GetIdentifierName();
        taken |= StringUtil::CIEquals(text, "rowid") || StringUtil::CIEquals(text, "pond_rowid") ||
                 StringUtil::CIEquals(text, "pond_number");
    }
    bool keyed = !taken && plan.table && select.from_table->type == TableReferenceType::BASE_TABLE &&
                 select.from_table->Cast<BaseTableRef>().Table() == plan.table->name &&
                 !plan.table->ColumnExists(Identifier("rowid")) && !plan.table->ColumnExists(Identifier("pond_rowid"));
    if (plan.sorted) {
        OrderModifier *order = nullptr;
        for (auto &modifier : node.modifiers) {
            if (modifier->type == ResultModifierType::ORDER_MODIFIER) order = &modifier->Cast<OrderModifier>();
        }
        // The sort belongs to a view or a subquery that this can't reach.
        if (!order) return false;
        auto append = [&](unique_ptr<ParsedExpression> key) {
            order->orders.emplace_back(OrderType::ASCENDING, OrderByNullType::NULLS_LAST, std::move(key));
        };
        if (keyed) append(make_uniq<ColumnRefExpression>(Identifier("rowid")));
        else for (idx_t i = 1; i <= plan.names.size(); i++) append(ConstantExpression::Integer(NumericCast<int32_t>(i)));
    }
    if (keyed) {
        auto key = make_uniq<ColumnRefExpression>(Identifier("rowid"));
        key->SetAlias(Identifier("pond_rowid"));
        select.select_list.push_back(std::move(key));
    }
    live.view = strdup(statements[0]->ToString().c_str());
    live.selective = plan.sorted || plan.filtered;
    live.filtered = plan.filtered;
    live.sorted = plan.sorted;
    if (keyed) {
        select.where_clause.reset();
        node.modifiers.clear();
        live.source = strdup(statements[0]->ToString().c_str());
    }
    return live.view && (live.source || !keyed);
}

// A sort without a limit reads and orders every row before it returns one.
static bool sorts_everything(Connection &connection, const char *sql) {
    auto statements = connection.ExtractStatements(sql);
    if (statements.size() != 1 || statements[0]->type != StatementType::SELECT_STATEMENT) return false;
    bool sorted = false;
    for (const auto &modifier : statements[0]->Cast<SelectStatement>().node->modifiers) {
        if (modifier->type == ResultModifierType::ORDER_MODIFIER) sorted = true;
        else return false;
    }
    return sorted;
}

bool pond_capture(duckdb_connection conn, const char *sql, PondPreview *p, uint64_t limit, PondLive *live,
                  char *error, size_t error_length) {
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        if (live && sorts_everything(connection, sql)) {
            LivePlan plan;
            PondLive sorted = {};
            // Let the query itself report any error in the statement.
            bool found = false;
            try { found = live_query(connection, sql, sorted, plan); }
            catch (const std::exception &) {}
            if (found && plan.rows > LIVE_ROWS) {
                for (auto &name : plan.names) p->names.push_back(name.GetIdentifierName());
                *live = sorted;
                return true;
            }
            free(sorted.view);
            free(sorted.source);
        }
        auto result = connection.Submit(sql);
        if (result->HasError()) { snprintf(error, error_length, "%s", result->GetError().c_str()); return false; }
        QueryResultStream<> stream(std::move(result));
        // A dynamic PIVOT, among others, doesn't know its schema until Fetch.
        auto chunk = stream.Fetch();
        if (stream.HasError()) { snprintf(error, error_length, "%s", stream.GetError().c_str()); return false; }
        auto &ctx = *connection.context;
        auto snapshot = make_shared_ptr<Snapshot>();
        snapshot->names = stream.GetNames();
        if (p->names.empty()) {
            for (auto &name : snapshot->names) p->names.push_back(name.GetIdentifierName());
            for (auto &type : stream.GetTypes()) p->types.push_back(type.ToString());
        }
        snapshot->values = make_shared_ptr<ColumnDataCollection>(ctx, stream.GetTypes());
        ColumnDataAppendState append;
        snapshot->values->InitializeAppend(append);
        if (chunk && limit) {
            first_rows(ctx, *p, *chunk, limit);
            // Hand off a full first page with real lookahead before asking
            // DuckDB for another chunk. A short page can finish immediately.
            if (p->visible && p->rows > p->visible) {
                publish(*p, chunk->size());
            }
        }
        bool probed = !live;
        PondLive candidate = {};
        std::unique_ptr<char, decltype(&free)> view(nullptr, free), source(nullptr, free);
        while (chunk) {
            snapshot->values->Append(append, *chunk);
            auto count = snapshot->values->Count();
            p->count.store(count);
            if (!probed && count >= LIVE_PROBE) {
                probed = true;
                LivePlan plan;
                if (live_query(connection, sql, candidate, plan)) {
                    view.reset(candidate.view);
                    source.reset(candidate.source);
                }
                if (view && !plan.filtered && plan.rows > LIVE_ROWS) count = LIVE_ROWS;
            }
            if (view && (count >= LIVE_ROWS || snapshot->values->AllocationSize() >= LIVE_BYTES)) {
                candidate.view = view.release();
                candidate.source = source.release();
                *live = candidate;
                return true;
            }
            chunk = stream.Fetch();
        }
        if (stream.HasError()) { snprintf(error, error_length, "%s", stream.GetError().c_str()); return false; }
        ctx.registered_state->Insert(snapshot_key, snapshot);
        return true;
    } catch (const std::exception &e) {
        try { snprintf(error, error_length, "%s", ErrorData(e).Message().c_str()); }
        catch (...) { snprintf(error, error_length, "%s", e.what()); }
    } catch (...) {
        snprintf(error, error_length, "Could not read DuckDB result.");
    }
    return false;
}

namespace {
// Threads that search ahead of the reader park their matches. The default of
// 10 MB fills up with a few thousand wide rows, and then only one thread works.
struct StreamBuffer {
    idx_t &size;
    const idx_t before;
    explicit StreamBuffer(ClientContext &ctx)
        : size(ClientConfig::GetConfig(ctx).max_streaming_buffer_size), before(size) { size = 256ULL << 20; }
    ~StreamBuffer() { size = before; }
};
}

bool pond_collect_rows(duckdb_connection conn, const char *sql, PondPreview *p, uint64_t limit,
                       char *error, size_t error_length) {
    try {
        auto &connection = *reinterpret_cast<Connection *>(conn);
        auto &ctx = *connection.context;
        StreamBuffer buffer(ctx);
        auto result = connection.Submit(sql);
        if (result->HasError()) { snprintf(error, error_length, "%s", result->GetError().c_str()); return false; }
        QueryResultStream<> stream(std::move(result));
        auto chunk = stream.Fetch();
        if (stream.HasError()) { snprintf(error, error_length, "%s", stream.GetError().c_str()); return false; }
        const auto width = stream.GetNames().size() - 1;
        for (idx_t i = 0; i < width; i++) {
            p->names.push_back(stream.GetNames()[i].GetIdentifierName());
            p->types.push_back(stream.GetTypes()[i].ToString());
        }
        const vector<LogicalType> type {stream.GetTypes()[width]};
        auto snapshot = make_shared_ptr<Snapshot>();
        snapshot->names = {Identifier("id")};
        snapshot->values = make_shared_ptr<ColumnDataCollection>(ctx, type);
        ColumnDataAppendState append;
        snapshot->values->InitializeAppend(append);
        DataChunk ids;
        ids.InitializeEmpty(type);
        bool shown = false;
        while (chunk) {
            ids.data[0].Reference(chunk->data[width]);
            ids.SetChildCardinality(chunk->size());
            snapshot->values->Append(append, ids);
            const auto count = snapshot->values->Count();
            // Matches can be rare, so a page may take many chunks to fill.
            if (!shown && first_rows(ctx, *p, *chunk, limit)) { shown = true; publish(*p, count); }
            else if (shown) p->count.store(count);
            chunk = stream.Fetch();
        }
        if (stream.HasError()) { snprintf(error, error_length, "%s", stream.GetError().c_str()); return false; }
        ctx.registered_state->Insert(found_key, snapshot);
        return true;
    } catch (const std::exception &e) {
        try { snprintf(error, error_length, "%s", ErrorData(e).Message().c_str()); }
        catch (...) { snprintf(error, error_length, "%s", e.what()); }
    } catch (...) {
        snprintf(error, error_length, "Could not search the result.");
    }
    return false;
}

// A 128-bit integer can have 39 digits, outside DuckDB's maximum DECIMAL
// precision. Convert only these leaves so adjacent nullable, decimal and
// binary members of a nested column keep their original types.
bool pond_parquet_type(duckdb_logical_type type) {
    if (!type) return false;
    try {
        auto &logical = *reinterpret_cast<LogicalType *>(type);
        auto wide = [](const LogicalType &t) {
            return t.id() == LogicalTypeId::HUGEINT || t.id() == LogicalTypeId::UHUGEINT ||
                   t.id() == LogicalTypeId::BIGNUM;
        };
        if (TypeVisitor::Contains(logical, wide)) {
            logical = TypeVisitor::VisitReplace(logical, [&](const LogicalType &t) -> LogicalType {
                if (wide(t)) return LogicalType::VARCHAR;
                return t;
            });
        }
        return true;
    } catch (...) { return false; }
}

bool pond_parquet_vector(duckdb_vector source, duckdb_vector target, idx_t rows) {
    if (!source || !target) return false;
    try {
        auto &input = *reinterpret_cast<Vector *>(source);
        auto &output = *reinterpret_cast<Vector *>(target);
        if (input.GetType() == output.GetType()) output.Reference(input);
        else VectorOperations::DefaultCast(input, output, rows, true);
        return true;
    } catch (...) { return false; }
}

namespace {
struct ExportInfo : TableFunctionInfo {
    vector<LogicalType> types;
    vector<Identifier> names;
    PondNextChunk next;
    void (*converted)(void *, uint64_t);
    void *data;
};

struct ExportBind : TableFunctionData {
    const ExportInfo &info;
    explicit ExportBind(const ExportInfo &info) : info(info) {}
};

struct ExportSource : GlobalTableFunctionState {
    std::mutex lock;
    idx_t batches = 0;
    bool done = false;
    idx_t MaxThreads() const override { return MAX_THREADS; }
};

struct ExportGroup : LocalTableFunctionState {
    // As many rows as DuckDB puts in a row group, unless they are large. No
    // memory limit applies to them until DuckDB has copied them.
    static constexpr idx_t ROWS = 122880, BYTES = 32ULL << 20;
    vector<duckdb_data_chunk> chunks;
    idx_t at = 0, batch = 0;
    void clear() {
        for (auto &chunk : chunks) duckdb_destroy_data_chunk(&chunk);
        chunks.clear();
        at = 0;
    }
    ~ExportGroup() override { clear(); }
};

unique_ptr<FunctionData> bind_export(ClientContext &, TableFunctionBindInput &input,
                                     vector<LogicalType> &types, vector<Identifier> &names) {
    const auto &info = input.info->Cast<ExportInfo>();
    types = info.types;
    names = info.names;
    return make_uniq<ExportBind>(info);
}

unique_ptr<GlobalTableFunctionState> init_export(ClientContext &, TableFunctionInitInput &) {
    return make_uniq<ExportSource>();
}

unique_ptr<LocalTableFunctionState> init_group(ExecutionContext &, TableFunctionInitInput &, GlobalTableFunctionState *) {
    return make_uniq<ExportGroup>();
}

void read_export(ClientContext &, TableFunctionInput &input, DataChunk &out) {
    const auto &info = input.bind_data->Cast<ExportBind>().info;
    auto &source = input.global_state->Cast<ExportSource>();
    auto &group = input.local_state->Cast<ExportGroup>();
    // The output refers to the chunk until DuckDB asks for the next one.
    if (group.at) duckdb_destroy_data_chunk(&group.chunks[group.at - 1]);
    if (group.at == group.chunks.size()) {
        group.clear();
        std::lock_guard<std::mutex> guard(source.lock);
        idx_t rows = 0, bytes = 0;
        const char *error = nullptr;
        while (!source.done && rows < ExportGroup::ROWS && bytes < ExportGroup::BYTES) {
            auto chunk = info.next(info.data, &error);
            if (!chunk) { source.done = true; break; }
            rows += duckdb_data_chunk_get_size(chunk);
            bytes += reinterpret_cast<DataChunk *>(chunk)->GetAllocationSize();
            group.chunks.push_back(chunk);
        }
        if (error) throw InvalidInputException("%s", error);
        if (group.chunks.empty()) return;
        group.batch = source.batches++;
    }
    auto &chunk = group.chunks[group.at];
    const auto count = duckdb_data_chunk_get_size(chunk);
    for (idx_t i = 0; i < out.ColumnCount(); i++)
        if (!pond_parquet_vector(duckdb_data_chunk_get_vector(chunk, i), reinterpret_cast<duckdb_vector>(&out.data[i]), count))
            throw InvalidInputException("Could not preserve the Parquet column values");
    out.SetChildCardinality(count);
    group.at++;
    info.converted(info.data, count);
}

OperatorPartitionData export_batch(ClientContext &, TableFunctionGetPartitionInput &input) {
    if (input.partition_info.RequiresPartitionColumns()) throw InternalException("An export has no partitions.");
    return OperatorPartitionData(input.local_state->Cast<ExportGroup>().batch);
}
}

bool pond_parquet_rows(duckdb_connection conn, duckdb_result *result, const char *const *names, uint64_t count,
                       PondNextChunk next, void (*converted)(void *, uint64_t), void *data) {
    try {
        auto info = make_shared_ptr<ExportInfo>();
        for (uint64_t i = 0; i < count; i++) {
            duckdb_logical_type type = duckdb_column_logical_type(result, i);
            const bool ok = pond_parquet_type(type);
            if (ok) info->types.push_back(*reinterpret_cast<LogicalType *>(type));
            duckdb_destroy_logical_type(&type);
            if (!ok) return false;
            info->names.emplace_back(names[i]);
        }
        info->next = next;
        info->converted = converted;
        info->data = data;
        TableFunction fn("export_rows", {}, read_export, bind_export, init_export, init_group);
        fn.function_info = info;
        fn.get_partition_data = export_batch;
        CreateTableFunctionInfo create(std::move(fn));
        reinterpret_cast<Connection *>(conn)->context->RegisterFunction(create);
        return true;
    } catch (...) {
        return false;
    }
}
