#!/usr/bin/env bash
# Create disposable inputs for tests/integration/schema-browser/schema-browser.spec.ts
# with the native DuckDB CLI. Open the printed directory in an isolated workspace.
# The caller owns this directory and can remove it after closing the workspace.
set -euo pipefail
work=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed task directory}/pond-schema.XXXXXXXX")
cd "$work"
mkdir inputs replacements
cd inputs

database() {
    duckdb -no-init -no-agent -bail -batch "$1.duckdb" >/dev/null
}

# b5b99c6ca15ee0cb. Inspect users, including the required non-key name column.
database single_table <<'SQL'
CREATE TABLE users(id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL,
    email VARCHAR(255) UNIQUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
INSERT INTO users(id, name, email) VALUES
    (1, 'Alice Smith', 'alice@example.com'), (2, 'Bob Johnson', 'bob@example.com');
SQL

# 5e821c52e56fdeee. Each link highlights one foreign key and its referenced key.
database multi_table <<'SQL'
CREATE TABLE customers(customer_id INTEGER PRIMARY KEY, company_name VARCHAR(100) NOT NULL, contact_email VARCHAR(255));
CREATE TABLE orders(order_id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(customer_id),
    order_date DATE, total_amount DECIMAL(10,2));
CREATE TABLE order_items(item_id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders(order_id),
    product_name VARCHAR(100), quantity INTEGER, unit_price DECIMAL(8,2));
INSERT INTO customers VALUES (1,'Acme Corp','orders@acme.com'), (2,'Tech Solutions','billing@techsol.com');
INSERT INTO orders VALUES (101,1,'2024-01-15',299.99), (102,2,'2024-01-16',599.50);
INSERT INTO order_items VALUES (1,101,'Widget A',2,149.99), (2,102,'Service Package',1,599.50);
SQL

# 5a9077e5cbb7ffa1 and 9cae1dd6c7d89536. Toggle both directions, refresh and
# verify that the single table remains visible and its layout is retained.
database layout_test <<< 'CREATE TABLE test_table(id INTEGER, name VARCHAR);'
database refresh_test <<< 'CREATE TABLE initial_table(id INTEGER);'

# 5ce037065dcbb9a2. Verify the four CSV columns, then replace only this test
# copy with the sibling replacement. F5 should add country without losing scope.
cat > sample_data.csv <<'CSV'
id,name,age,city
1,Alice,25,New York
2,Bob,30,San Francisco
3,Charlie,35,Chicago
CSV
sed '1s/$/,country/;2,$s/$/,USA/' sample_data.csv > ../replacements/sample_data.csv

# 14ffd8bdd3f27a9b. The view omits category and has no primary key.
database views_test <<'SQL'
CREATE TABLE products(product_id INTEGER PRIMARY KEY, product_name VARCHAR(100), price DECIMAL(10,2), category VARCHAR(50));
CREATE VIEW expensive_products AS SELECT product_id, product_name, price FROM products WHERE price > 100;
INSERT INTO products VALUES (1,'Laptop',999.99,'Electronics'), (2,'Mouse',29.99,'Electronics'), (3,'Desk',299.99,'Furniture');
SQL

# 554191df182b3fdd and 9423fb3b4ad9234c. No phantom objects from the empty
# catalog. The large catalog should warn about 60 tables and allow navigation.
database empty <<< 'SELECT 1;'
for i in {0..59}; do printf 'CREATE TABLE table_%d(id INTEGER PRIMARY KEY, data VARCHAR(100));\n' "$i"; done | database large_schema

# d4436ef076cddd60. Choose users in both catalogs and both schemas, select
# different links, drag a header, pan, zoom and reopen the saved workspace.
database archive <<'SQL'
CREATE SCHEMA history;
CREATE TABLE users(id INTEGER PRIMARY KEY, manager_id INTEGER REFERENCES users(id));
CREATE TABLE history.users(id INTEGER PRIMARY KEY, username VARCHAR);
CREATE TABLE tickets(id INTEGER PRIMARY KEY, creator INTEGER REFERENCES users(id), reviewer INTEGER REFERENCES users(id));
SQL
printf '%s\n' "$PWD"
