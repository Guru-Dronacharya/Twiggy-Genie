"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

const CITIES = ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"];
const DIETS = [
  { value: "veg", label: "Vegetarian" },
  { value: "jain", label: "Jain" },
  { value: "eggetarian", label: "Eggetarian" },
  { value: "nonveg", label: "Non-Veg" },
];

export default function SignupPage() {
  const router = useRouter();
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [city, setCity] = useState("Bengaluru");
  const [addressText, setAddressText] = useState("");
  const [diet, setDiet] = useState("veg");
  const [allergensRaw, setAllergensRaw] = useState("");
  const [budgetRaw, setBudgetRaw] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const allergens = allergensRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const budget = budgetRaw.trim() ? Number(budgetRaw) : undefined;

      const payload: Record<string, unknown> = {
        email,
        password,
        city,
        diet,
        allergens,
      };
      if (displayName.trim()) payload.display_name = displayName.trim();
      if (addressText.trim()) payload.address_text = addressText.trim();
      if (budget !== undefined && Number.isFinite(budget)) payload.default_budget_inr = Math.floor(budget);

      const res = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message ?? "Sign up failed.");
        return;
      }
      router.push("/");
      router.refresh();
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-wrap">
      <div className="card auth-card">
        <h1>Create Twiggy Account</h1>
        <p className="muted" style={{ marginTop: 0, marginBottom: 16 }}>
          Set your diet, allergens, city, and default budget.
        </p>

        {error && <div className="banner banner-err">{error}</div>}

        <form onSubmit={onSubmit}>
          <div className="field">
            <label htmlFor="display_name">Name (optional)</label>
            <input
              id="display_name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input
              id="email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password (min 8 chars)</label>
            <input
              id="password"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="city">City</label>
              <select id="city" value={city} onChange={(e) => setCity(e.target.value)}>
                {CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="diet">Diet</label>
              <select id="diet" value={diet} onChange={(e) => setDiet(e.target.value)}>
                {DIETS.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="address">Address (optional — defaults to city centre)</label>
            <input
              id="address"
              type="text"
              placeholder="e.g. Indiranagar 100ft Rd"
              value={addressText}
              onChange={(e) => setAddressText(e.target.value)}
            />
          </div>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="allergens">Allergens (comma-separated)</label>
              <input
                id="allergens"
                type="text"
                placeholder="e.g. peanut, dairy"
                value={allergensRaw}
                onChange={(e) => setAllergensRaw(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="budget">Default budget (₹)</label>
              <input
                id="budget"
                type="number"
                min={1}
                placeholder="e.g. 500"
                value={budgetRaw}
                onChange={(e) => setBudgetRaw(e.target.value)}
              />
            </div>
          </div>
          <button type="submit" className="btn btn-primary" style={{ width: "100%" }} disabled={submitting}>
            {submitting ? "Creating account..." : "Sign up"}
          </button>
        </form>

        <p className="muted" style={{ marginTop: 16, marginBottom: 0, fontSize: 13 }}>
          Already have an account? <Link href="/login">Log in</Link>
        </p>
      </div>
    </main>
  );
}
