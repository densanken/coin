export const parseDiscordIds = (name: string, value: string | undefined) => {
  const ids = (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  if (ids.length === 0) {
    throw new Error(`${name} is not set`);
  }
  const invalid = ids.find((id) => !/^\d{1,20}$/.test(id));
  if (invalid !== undefined) {
    throw new Error(`${name} has an invalid id: ${invalid}`);
  }
  return new Set(ids);
};
