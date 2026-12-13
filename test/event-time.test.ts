import assert from "node:assert/strict";
import { test } from "node:test";
import { eventClauses, relativeWindow } from "../src/lib/knowledge/event-time.ts";

const anchor = new Date("2023-04-22T08:01:00Z"); // a Saturday
const day = (d: Date) => d.toISOString().slice(0, 10);

test("relative references resolve to a valid-time window anchored at the question", () => {
  const sat = relativeWindow("Who did I go with to the music event last Saturday?", anchor)!;
  assert.deepEqual([day(sat.from), day(sat.to)], ["2023-04-14", "2023-04-17"]);
  const five = relativeWindow("What was the social media activity I participated 5 days ago?", anchor)!;
  assert.ok(five.from <= new Date("2023-04-17") && five.to > new Date("2023-04-17"));
  const twoWeeks = relativeWindow("an art-related event two weeks ago", anchor)!;
  assert.ok(twoWeeks.from <= new Date("2023-04-08") && twoWeeks.to > new Date("2023-04-08"));
  const months = relativeWindow("Which airline did I fly with the most in March and April?", anchor)!;
  assert.deepEqual([day(months.from), day(months.to)], ["2023-03-01", "2023-05-01"]);
  assert.equal(day(relativeWindow("what did I buy in December", anchor)!.from), "2022-12-01", "a later month means last year");
  assert.equal(relativeWindow("You may want to check the deploy", anchor), null, "the verb 'may' is not a month");
  assert.equal(relativeWindow("Where is the office?", anchor), null);
  const past = relativeWindow("the concerts I attended in the past two months", anchor)!;
  assert.ok(past.from <= new Date("2023-02-22") && past.to > anchor, "a 'past N months' span ends at the question");
});

test("questions relating several events split into one retrieval clause per event", () => {
  assert.deepEqual(eventClauses("Which event did I participate in first, the volleyball league or the charity 5K run?"),
    ["volleyball league", "charity 5K run"]);
  assert.deepEqual(eventClauses("What is the order of the three events: 'I signed up for the rewards program', 'I used a coupon on diapers', and 'I redeemed cashback'?"),
    ["I signed up for the rewards program", "I used a coupon on diapers", "I redeemed cashback"]);
  assert.deepEqual(eventClauses("How long had I been a member of the book club when I attended the meetup?"),
    ["a member of the book club", "attended the meetup"]);
  assert.deepEqual(eventClauses("How many days passed between the day I finished reading the novel and the day I started reading the guide?"),
    ["I finished reading the novel", "I started reading the guide"]);
  assert.deepEqual(eventClauses("Where is the office?"), []);
  assert.deepEqual(eventClauses("Should we use Postgres or MySQL?"), [], "a plain alternative is not an event comparison");
  assert.deepEqual(eventClauses("There is an inverse relationship between hip fractures and statin use."), [], "a relationship is not two events");
});
