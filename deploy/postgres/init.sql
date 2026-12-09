-- One Postgres, one schema per owner (design.md D9). Each service logs in as its own role and
-- can write only its own schemas, so "no cross-schema writes" is enforced by the database.
-- Passwords come from the container's environment (see deploy/compose/postgres.yml).
\set cloud_pw `echo "$NEXUS_CLOUD_DB_PASSWORD"`
\set fleet_pw `echo "$NEXUS_FLEET_DB_PASSWORD"`

CREATE ROLE nexus_cloud LOGIN PASSWORD :'cloud_pw';
CREATE ROLE nexus_fleet LOGIN PASSWORD :'fleet_pw';

CREATE SCHEMA core AUTHORIZATION nexus_cloud;
CREATE SCHEMA atlassian AUTHORIZATION nexus_cloud;
CREATE SCHEMA ledger AUTHORIZATION nexus_cloud;
CREATE SCHEMA fleet AUTHORIZATION nexus_fleet;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO nexus_cloud;
REVOKE ALL ON SCHEMA fleet FROM nexus_cloud;
REVOKE ALL ON SCHEMA core, atlassian, ledger FROM nexus_fleet;

ALTER ROLE nexus_cloud SET search_path = core, public;
ALTER ROLE nexus_fleet SET search_path = fleet;
