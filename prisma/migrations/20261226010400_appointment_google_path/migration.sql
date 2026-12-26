-- Which of the two Google Calendar integrations last wrote the appointment: 'mcp', or 'rest'. NULL is
-- the REST one, the only one there was. The legacy integration finds a customer's events by a private
-- property on the event, which Google's MCP server cannot write: this says which ones may lack it.
ALTER TABLE "appointments" ADD COLUMN "google_path" TEXT;
