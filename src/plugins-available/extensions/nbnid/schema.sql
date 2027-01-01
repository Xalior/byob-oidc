CREATE TABLE nbnid_keys (
    key_id       CHAR(16)     CHARACTER SET ascii   COLLATE ascii_bin   NOT NULL PRIMARY KEY,
    sub          VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    hmac_key     CHAR(32)     CHARACTER SET ascii   COLLATE ascii_bin   NOT NULL,
    created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_address VARCHAR(45)  CHARACTER SET ascii   COLLATE ascii_bin   NOT NULL,
    label        VARCHAR(64)  CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    INDEX nbnid_keys_sub (sub)
);
