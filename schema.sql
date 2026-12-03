CREATE TABLE IF NOT EXISTS enquiries (
 id uuid PRIMARY KEY,
 created_at timestamptz NOT NULL DEFAULT now(),
 name text NOT NULL,
 email text NOT NULL,
 company text NOT NULL,
 topics text[] NOT NULL,
 message text NOT NULL,
 source text NOT NULL,
 page text NOT NULL
);
CREATE TABLE IF NOT EXISTS enquiry_rate_limits (
 bucket bigint NOT NULL,
 ip_digest text NOT NULL,
 hits integer NOT NULL,
 PRIMARY KEY (bucket,ip_digest)
);

