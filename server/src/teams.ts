import type { MatchSetup, Team } from "../../shared/types.ts";

// Teams and players are invented, so no made-up score is ever pinned on a real cricketer.
const team = (name: string, short: string, players: string[], keeper: string): Team => ({
  name,
  short,
  players,
  bowlers: players.slice(5),
  keeper,
});

const jaipur = team("Jaipur Jackals", "JJ", [
  "Veer Rathore", "Kabir Solanki", "Dev Shekhawat", "Arnav Mathur", "Rudra Chauhan",
  "Ishaan Bhati", "Zaid Qureshi", "Manav Gehlot", "Tejas Purohit", "Omkar Joshi", "Sahil Meena",
], "Arnav Mathur");

const kochi = team("Kochi Kraits", "KK", [
  "Nikhil Menon", "Aadi Varma", "Rohan Kurian", "Vivek Nambiar", "Joel Thomas",
  "Hari Pillai", "Farhan Ali", "Abel Mathew", "Sreejith Nair", "Kiran Das", "Basil Paul",
], "Rohan Kurian");

const lucknow = team("Lucknow Lanterns", "LL", [
  "Aarav Tripathi", "Yash Srivastava", "Imran Siddiqui", "Kartik Awasthi", "Samar Rizvi",
  "Pranav Mishra", "Danish Khan", "Ankit Yadav", "Rajat Verma", "Mohit Pal", "Adil Ansari",
], "Kartik Awasthi");

const chennai = team("Chennai Comets", "CC", [
  "Surya Raghavan", "Karthik Balan", "Naveen Selvam", "Ashwath Iyer", "Vignesh Kumar",
  "Pradeep Mani", "Harish Babu", "Dinesh Rajan", "Mugilan Anand", "Santhosh Velu", "Arul Prakash",
], "Naveen Selvam");

export const DEMO_ID = "demo";

export const MATCHES: readonly MatchSetup[] = [
  { id: DEMO_ID, title: "Always-live demo", venue: "Krikbuzz Oval", oversPerInnings: 20, teams: [jaipur, kochi] },
  { id: "ll-cc", title: "Ten-over special", venue: "Gomti Ground", oversPerInnings: 10, teams: [lucknow, chennai] },
  { id: "kk-ll", title: "Five-over dash", venue: "Backwater Park", oversPerInnings: 5, teams: [kochi, lucknow] },
];
