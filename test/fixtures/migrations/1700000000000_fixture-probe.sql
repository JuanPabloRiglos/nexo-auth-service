-- Up Migration
CREATE TABLE fixture_probe (id integer PRIMARY KEY);

-- Down Migration
DROP TABLE fixture_probe;
