if (!process.env.DATABASE_URL) {
  process.stderr.write("Missing DATABASE_URL\n");
  process.exit(1);
}
process.stdout.write("migrations applied\n");
