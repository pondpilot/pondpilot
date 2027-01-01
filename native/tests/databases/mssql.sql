CREATE DATABASE sales;
GO
CREATE LOGIN reader WITH PASSWORD = 'pa''ss w\ord;"1', CHECK_POLICY = OFF;
GO
USE sales;
GO
CREATE SCHEMA sales;
GO
CREATE SCHEMA [Odd Schema];
GO
CREATE TABLE sales.customers(id int PRIMARY KEY, name nvarchar(80) NOT NULL, email varchar(80) UNIQUE);
CREATE TABLE sales.digits(d int);
INSERT INTO sales.digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);
INSERT INTO sales.customers SELECT 1 + a.d * 10 + b.d, concat('customer ', 1 + a.d * 10 + b.d), concat(1 + a.d * 10 + b.d, '@example.com') FROM sales.digits a, sales.digits b;
CREATE TABLE sales.orders(id bigint PRIMARY KEY, customer int REFERENCES sales.customers(id), amount decimal(12,2), placed datetime2);
INSERT INTO sales.orders SELECT 1 + a.d * 1000 + b.d * 100 + c.d * 10 + e.d + f.d * 10000, 1 + c.d * 10 + e.d, e.d, '2026-01-01' FROM sales.digits a, sales.digits b, sales.digits c, sales.digits e, sales.digits f WHERE f.d < 2;
CREATE TABLE sales.untouched(i int);
CREATE SEQUENCE sales.numbers START WITH 1;
CREATE TABLE dbo.kinds(u uniqueidentifier, x xml, b varbinary(20), t bit, m money, d datetimeoffset, v sql_variant, n nvarchar(max));
INSERT INTO dbo.kinds VALUES ('6F9619FF-8B86-D011-B42D-00C04FC964FF', '<a>1</a>', 0xdeadbeef, 1, 12.5, '2026-12-31 12:34:56 +02:00', 42, N'ünï 🦆');
CREATE TABLE [Odd Schema].[Mixed "Case" ]]Tbl]([Select] int, [ünï] nvarchar(10));
INSERT INTO [Odd Schema].[Mixed "Case" ]]Tbl] VALUES (1, N'ä');
GO
CREATE VIEW sales.large AS SELECT * FROM sales.orders WHERE amount > 8;
GO
CREATE USER reader FOR LOGIN reader;
ALTER ROLE db_owner ADD MEMBER reader;
GO
