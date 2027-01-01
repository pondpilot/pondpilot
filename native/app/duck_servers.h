#pragma once

// The clients of database servers ignore DuckDB's interrupt while they wait for
// an answer. A server that hangs, or a query that runs for minutes there, would
// then hold its tab, and PondPilot itself when it quits. Cutting the app's own
// connections to that address ends the wait. The client opens new ones later.
#ifdef _WIN32
bool pond_server_add(uint64_t id, const char *alias, const char *target) { (void)id; (void)alias; (void)target; return true; }
void pond_server_remove(uint64_t id, const char *alias) { (void)id; (void)alias; }
void pond_server_cut(uint64_t id, const char *alias) { (void)id; (void)alias; }
int pond_server_reach(uint64_t id, const char *alias, bool (*stopped)(const void *), const void *data) {
    (void)id; (void)alias; (void)stopped; (void)data;
    return 1;
}
static void cut_servers(Query *q) { (void)q; }
static void free_servers(Workspace *w) { (void)w; }
#else
#include <dirent.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>

struct Server {
    char *alias;
    struct addrinfo *addresses;
    struct Server *next;
};

static void free_server(struct Server *s) {
    if (s->addresses) freeaddrinfo(s->addresses);
    free(s->alias);
    free(s);
}

static void free_servers(Workspace *w) {
    while (w->servers) {
        struct Server *next = w->servers->next;
        free_server(w->servers);
        w->servers = next;
    }
}

void pond_server_remove(uint64_t id, const char *alias) {
    Workspace *w = ((Query *)(uintptr_t)id)->workspace;
    pthread_mutex_lock(&w->registry);
    for (struct Server **p = &w->servers; *p; p = &(*p)->next) {
        if (strcmp((*p)->alias, alias)) continue;
        struct Server *s = *p;
        *p = s->next;
        free_server(s);
        break;
    }
    pthread_mutex_unlock(&w->registry);
}

// The target is kind://host:port/database. A socket file has no address, and no
// network that could fail. An unknown name is the client's error to report.
bool pond_server_add(uint64_t id, const char *alias, const char *target) {
    const char *host = strstr(target, "://"), *end = host ? strchr(host + 3, '/') : NULL;
    struct Server *s = calloc(1, sizeof(*s));
    if (!s || !(s->alias = strdup(alias))) { free(s); return false; }
    if (end && end > host + 3) {
        char *name = strndup(host + 3, (size_t)(end - host - 3)), *port = name ? strrchr(name, ':') : NULL;
        if (port) {
            *port++ = 0;
            char *bare = name;
            const size_t n = strlen(name);
            if (*name == '[' && name[n - 1] == ']') { name[n - 1] = 0; bare++; }
            struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM };
            if (getaddrinfo(bare, port, &hints, &s->addresses)) s->addresses = NULL;
        }
        free(name);
    }
    pond_server_remove(id, alias);
    Workspace *w = ((Query *)(uintptr_t)id)->workspace;
    pthread_mutex_lock(&w->registry);
    s->next = w->servers;
    w->servers = s;
    pthread_mutex_unlock(&w->registry);
    return true;
}

// Port 0 stands for any. The client looks up that of a named SQL Server.
static bool same_peer(const struct sockaddr_storage *peer, const struct Server *s) {
    for (const struct addrinfo *a = s->addresses; a; a = a->ai_next) {
        if (a->ai_family != peer->ss_family) continue;
        if (a->ai_family == AF_INET) {
            const struct sockaddr_in *x = (const void *)a->ai_addr, *y = (const void *)peer;
            if ((!x->sin_port || x->sin_port == y->sin_port) && x->sin_addr.s_addr == y->sin_addr.s_addr) return true;
        } else if (a->ai_family == AF_INET6) {
            const struct sockaddr_in6 *x = (const void *)a->ai_addr, *y = (const void *)peer;
            if ((!x->sin6_port || x->sin6_port == y->sin6_port) && !memcmp(&x->sin6_addr, &y->sin6_addr, sizeof(x->sin6_addr))) return true;
        }
    }
    return false;
}

static void cut(const struct Server *s) {
    DIR *files = s->addresses ? opendir("/dev/fd") : NULL;
    for (struct dirent *entry; files && (entry = readdir(files));) {
        char *end;
        const long fd = strtol(entry->d_name, &end, 10);
        struct sockaddr_storage peer;
        socklen_t size = sizeof(peer);
        if (end == entry->d_name || *end || fd == dirfd(files) || getpeername((int)fd, (struct sockaddr *)&peer, &size)) continue;
        if (same_peer(&peer, s)) shutdown((int)fd, SHUT_RDWR);
    }
    if (files) closedir(files);
}

#define POND_REACH_WITHIN 8000

static int reach(const struct addrinfo *a, bool (*stopped)(const void *), const void *data) {
    const int fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
    if (fd < 0) return 0;
    int result = 0;
    if (!fcntl(fd, F_SETFL, O_NONBLOCK) && (!connect(fd, a->ai_addr, a->ai_addrlen) || errno == EINPROGRESS)) {
        struct pollfd wait = { .fd = fd, .events = POLLOUT };
        for (int waited = 0; !result && waited < POND_REACH_WITHIN && !stopped(data); waited += 100) {
            if (poll(&wait, 1, 100) < 1) continue;
            int error = 0;
            socklen_t size = sizeof(error);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) || error) break;
            result = 1;
        }
    }
    close(fd);
    return result;
}

// Snowflake's driver tries an address for minutes and can't be interrupted. So
// look first whether anything answers there. Returns 1 if so, 0 if not and -1
// for an unknown name. Behind a proxy only the driver can tell.
int pond_server_reach(uint64_t id, const char *alias, bool (*stopped)(const void *), const void *data) {
    static const char *const proxies[] = {"https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"};
    for (size_t i = 0; i < sizeof(proxies) / sizeof(*proxies); i++) {
        const char *proxy = getenv(proxies[i]);
        if (proxy && *proxy) return 1;
    }
    Workspace *w = ((Query *)(uintptr_t)id)->workspace;
    // Only the thread that added this entry removes it.
    pthread_mutex_lock(&w->registry);
    struct Server *s = w->servers;
    while (s && strcmp(s->alias, alias)) s = s->next;
    pthread_mutex_unlock(&w->registry);
    if (!s || !s->addresses) return -1;
    int result = 0;
    for (const struct addrinfo *a = s->addresses; a && !result && !stopped(data); a = a->ai_next) result = reach(a, stopped, data);
    return result;
}

void pond_server_cut(uint64_t id, const char *alias) {
    Workspace *w = ((Query *)(uintptr_t)id)->workspace;
    pthread_mutex_lock(&w->registry);
    for (struct Server *s = w->servers; s; s = s->next) if (!strcmp(s->alias, alias)) cut(s);
    pthread_mutex_unlock(&w->registry);
}

// Spare the servers that this query does not name, unless it names none. Then
// the tab has one of them as its default, or a view reads from it.
static void cut_servers(Query *q) {
    Workspace *w = q->workspace;
    pthread_mutex_lock(&w->registry);
    bool named = false;
    for (struct Server *s = w->servers; s; s = s->next) named |= q->sql && strcasestr(q->sql, s->alias);
    for (struct Server *s = w->servers; s; s = s->next) if (!named || strcasestr(q->sql, s->alias)) cut(s);
    pthread_mutex_unlock(&w->registry);
}
#endif

static uint64_t milliseconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}

// A cancelled query that still runs after this long waits for a server.
#define POND_CUT_AFTER 2000
#define POND_CUT_ON_CLOSE 300

// A client that even ignores this is left to itself. Its thread ends in the
// background, and the app neither waits for it nor exits through it.
#define POND_GIVE_UP_AFTER 3000
static atomic_uint orphans;

void pond_orphan(void *(*finish)(void *), void *data) {
    pthread_t thread;
    atomic_fetch_add(&orphans, 1);
    // Without a thread it stays around until the process ends.
    if (!pthread_create(&thread, NULL, finish, data)) pthread_detach(thread);
}

void pond_orphan_done(void) { atomic_fetch_sub(&orphans, 1); }

void pond_leave(uint32_t code) {
    if (!atomic_load(&orphans)) return;
    fflush(NULL);
    _exit((int)code);
}

static void cut_when_due(Query *q) {
    if (!q->workspace->servers || milliseconds() < q->cut_at) return;
    q->cut_at = milliseconds() + POND_CUT_ON_CLOSE;
    cut_servers(q);
}
