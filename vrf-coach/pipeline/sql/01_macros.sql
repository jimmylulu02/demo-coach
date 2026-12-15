-- Decoders for the few properties vrfkit leaves raw (value_* null, raw_bits set).
-- raw_bits holds the property's bits LSB-first from byte 0, so byte-aligned encodings
-- can be read byte by byte.

-- Unsigned byte i (0-based) of a blob; NULL past the end.
CREATE OR REPLACE MACRO raw_byte(b, i) AS
    CASE WHEN octet_length(b) > i
         THEN ('0x' || substr(hex(b), 2 * i + 1, 2))::INTEGER END;

-- UE SerializeIntPacked (object references / NetGUIDs): 7 value bits per byte, low bit = "more".
CREATE OR REPLACE MACRO packed_uint(b) AS
    (raw_byte(b, 0) >> 1)
    + CASE WHEN raw_byte(b, 0) & 1 = 1 THEN (raw_byte(b, 1) >> 1) << 7 ELSE 0 END
    + CASE WHEN raw_byte(b, 0) & 1 = 1 AND raw_byte(b, 1) & 1 = 1 THEN (raw_byte(b, 2) >> 1) << 14 ELSE 0 END
    + CASE WHEN raw_byte(b, 0) & 1 = 1 AND raw_byte(b, 1) & 1 = 1 AND raw_byte(b, 2) & 1 = 1
           THEN (raw_byte(b, 3) >> 1) << 21 ELSE 0 END;

-- Little-endian signed 32-bit integer.
CREATE OR REPLACE MACRO le_i32(b) AS
    (raw_byte(b, 0) + (raw_byte(b, 1) << 8) + (raw_byte(b, 2) << 16) + (raw_byte(b, 3)::BIGINT << 24))::BIGINT
    - CASE WHEN raw_byte(b, 3) >= 128 THEN 4294967296 ELSE 0 END;

-- A small enum sent in fewer than 8 bits.
CREATE OR REPLACE MACRO small_enum(b) AS raw_byte(b, 0);

-- Replicated values are "last write wins" in wire order; `fields.file_row_number` is wire order.
