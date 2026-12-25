import { afterEach, describe, expect, it } from "vitest";
import {
  classifyWeather,
  clearWeatherCache,
  fetchCityWeather,
  getIstTimeSlot,
  scoreSuggestionCandidate,
} from "@/core/suggestions";

afterEach(() => {
  clearWeatherCache();
});

describe("time-of-day and weather suggestion rules", () => {
  it("maps Asia/Kolkata hours to breakfast, lunch, snack, dinner, and late_night", () => {
    // UTC + 5:30 = IST
    expect(getIstTimeSlot(new Date("2026-12-25T02:30:00Z"))).toBe("breakfast"); // 08:00 IST
    expect(getIstTimeSlot(new Date("2026-12-25T07:30:00Z"))).toBe("lunch"); // 13:00 IST
    expect(getIstTimeSlot(new Date("2026-12-25T11:00:00Z"))).toBe("snack"); // 16:30 IST
    expect(getIstTimeSlot(new Date("2026-12-25T15:00:00Z"))).toBe("dinner"); // 20:30 IST
    expect(getIstTimeSlot(new Date("2026-12-25T18:30:00Z"))).toBe("late_night"); // 00:00 IST
    expect(getIstTimeSlot(new Date("2026-12-24T22:30:00Z"))).toBe("late_night"); // 04:00 IST
  });

  it("classifies hot and rainy Open-Meteo responses and returns null on API failure", async () => {
    expect(classifyWeather(34, 0)).toBe("hot");
    expect(classifyWeather(24, 61)).toBe("rainy");
    expect(classifyWeather(24, 1)).toBe("mild");

    const hotWeather = await fetchCityWeather("Bengaluru", {
      bypassCache: true,
      fetchFn: async () =>
        new Response(JSON.stringify({ current: { temperature_2m: 33.4, weather_code: 1 } }), {
          status: 200,
        }),
    });
    expect(hotWeather).toEqual({ temperature_c: 33.4, weather_code: 1, condition: "hot" });

    const rainyWeather = await fetchCityWeather("Mumbai", {
      bypassCache: true,
      fetchFn: async () =>
        new Response(JSON.stringify({ current: { temperature_2m: 25, weather_code: 63 } }), {
          status: 200,
        }),
    });
    expect(rainyWeather).toEqual({ temperature_c: 25, weather_code: 63, condition: "rainy" });

    // HTTP 500 or network throw -> null (no invented weather)
    const err500 = await fetchCityWeather("Delhi", {
      bypassCache: true,
      fetchFn: async () => new Response("down", { status: 500 }),
    });
    expect(err500).toBeNull();

    const errNet = await fetchCityWeather("Delhi", {
      bypassCache: true,
      fetchFn: async () => {
        throw new Error("network timeout");
      },
    });
    expect(errNet).toBeNull();
  });

  it("scores hot, rainy, and time-only dishes with accurate reasons", () => {
    const hotSalad = scoreSuggestionCandidate({
      dishName: "Fresh Fruit Salad",
      cuisine: "Healthy",
      spiceLevel: 0,
      rating: 4.5,
      timeSlot: "lunch",
      weather: { temperature_c: 34, weather_code: 0, condition: "hot" },
    });
    expect(hotSalad.reason).toContain("34°C");

    const rainyChai = scoreSuggestionCandidate({
      dishName: "Masala Chai & Pakora",
      cuisine: "Street Food",
      spiceLevel: 2,
      rating: 4.5,
      timeSlot: "snack",
      weather: { temperature_c: 23, weather_code: 61, condition: "rainy" },
    });
    expect(rainyChai.reason).toMatch(/rainy/i);

    const noWeather = scoreSuggestionCandidate({
      dishName: "Masala Dosa",
      cuisine: "South Indian",
      spiceLevel: 2,
      rating: 4.6,
      timeSlot: "breakfast",
      weather: null,
    });
    expect(noWeather.reason).toBe("Great for breakfast");
    expect(noWeather.reason).not.toMatch(/°C|rainy|hot/i);
  });
});
