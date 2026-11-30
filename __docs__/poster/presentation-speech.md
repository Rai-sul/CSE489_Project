# Poster Presentation Speech (10 minutes, 2 speakers)

**Speaker 1:** MD. Raisul Islam Mahi  **Speaker 2:** MD. Tahmid Kabir
The numbers 01–08 match the numbered boxes on the poster. Point at each box as you talk about it.
About 1,100 words in total: about 9 minutes at a calm pace, which leaves 1 minute for pointing and pauses.

---

## 1. Opening — Mahi (0:00 – 0:40) · *title band*

Good morning, respected panel members.
I am Raisul Islam Mahi, and this is my partner, Tahmid Kabir.
Our supervisor is Mr. Md. Aquib Azmain.

Our project is **"A Gender Aware Multi Passenger Ride Pooling System."**
In simple words: we help people who are going the same way share one car or CNG.
They pay less, the roads get fewer cars, and women can travel safely.

---

## 2. Problem and Solution — Mahi (0:40 – 2:00) · *boxes 01 and 02*

Let me start with the problem.
In Dhaka, most cars and CNGs carry **only one passenger**. The other seats go empty.
Because of this, a daily ride costs too much for students and office workers, and the roads stay jammed.

We found five problems:
**One**, seats ride empty.
**Two**, solo rides cost a lot.
**Three**, many women do not feel safe sharing a ride with strangers.
**Four**, there is no easy way to plan a shared ride ahead of time.
**Five**, shared rides can mean long detours in traffic.

Our project answers each one.
Instant pooling fills the empty seats.
One shared route and a shared fare cut the cost.
Female-only pools make sharing safe for women.
Advance booking lets you plan ahead.
And a traffic-aware route keeps detours short.

---

## 3. Objective — Mahi (2:00 – 2:30) · *box 03*

So our objective is simple:
to build a smart ride-pooling platform that makes shared travel **safe, efficient and economical**,
both for rides you need right now and for rides you book in advance.

In three words: **cheaper, safer, greener.**

---

## 4. Planned Features — Mahi (2:30 – 4:15) · *box 04*

We have four main features.

**First, Instant Pooling.**
You enter your pickup and drop-off.
The app shows pools that are already going your way, with your fare and how many extra minutes the trip will take.
You join with one tap. If nothing fits, the app makes a new pool for you.

**Second, Advance Booking.**
You can book up to **seven days** ahead.
The system groups riders whose pickup times are within **30 minutes** and whose routes match.
Before the trip, every rider confirms. When at least two riders confirm, the system finds a driver.
If your plans change, the system matches you again.

**Third, Female-Only Pools.**
A woman can choose to ride only with other women.
The server checks her saved profile, so nobody can fake it.

**Fourth, the Combined Best Route.**
Everyone in the pool shares **one route**.
The system tries every order of pickups and drop-offs and picks the fastest one, using real road times.
For the best few pools, it also checks **live traffic**.
And no rider's trip can grow by more than **7 minutes or 25 percent**, whichever is smaller.

Now Tahmid will show you how one ride actually works.

---

## 5. Activity Diagram — Tahmid (4:15 – 6:00) · *box 05*

Thank you, Mahi.
This is our activity diagram. It has three lanes:
the **rider** in black, **our system** in grey, and the **driver** in yellow.
Let me follow one shared ride from top to bottom.

The rider enters pickup, drop-off and time.
At the same time, the driver goes online and shares their location.

Our system finds pools on the rider's route.
It uses a hexagon grid called **H3**, made by Uber, to find nearby pools quickly.
Then it checks real road times.
If a pool matches, the rider joins it. If not, a new pool is created.

If the ride is **scheduled**, the pool waits until pickup time.
If it is **ride now**, the system offers the pool to nearby drivers right away.
The driver checks the stops and accepts.
If the driver says no, the offer goes out again.

After a driver is assigned, the rider watches the car **live on the map**.
The driver picks up and drops off everyone in the best order.
When the ride is complete, the system splits the fare.
The rider pays by wallet or cash, and finally both sides rate each other.

---

## 6. System Architecture — Tahmid (6:00 – 7:30) · *box 06*

Now the system architecture.

At the top we have two mobile apps: the **Rider App** and the **Driver App**.
Both are built with **React Native** and run on Android.

The apps talk to our **RidePool Server** through secure HTTPS requests.
The server is built with **Node.js, Express and TypeScript**.
Each request goes through routes, then controllers, then services.
The services do the real work: matching, fares, wallet and booking.

Our data lives in **Supabase**. It gives us a PostgreSQL database, user login, and **Realtime**.
Realtime pushes live updates, like the driver's location or a new rider joining, straight to the apps.

One important point: if two riders try to take the **last seat at the same moment**,
a locked database function lets only one of them in.
So a car is never overfilled, and two drivers can never accept the same pool.

On the right are outside services:
**OSRM** for free road times, **Google Maps** for traffic and navigation,
**Firebase** for push notifications, and a payment gateway, **bKash and SSLCommerz**, which is planned.

---

## 7. Why It Matters — Mahi (7:30 – 8:30) · *box 07*

Why does this matter?

**Economically**, every rider pays less.
A pool of two gets **25 percent off**, a pool of three gets **35 percent off**, and the fare is shared.
We also keep our own costs low: we use free, open-source routing and call paid Google services only when needed.

**Environmentally**, fewer cars carry the same people, so we burn less fuel and make less CO₂.

**For Dhaka**, it is made for local life: CNGs and cars, prices in taka, and bKash.
Fewer cars also means less traffic.

And for **safety**, women can share rides with confidence.

---

## 8. Current Progress — Tahmid (8:30 – 9:35) · *box 08*

Finally, our current progress. These are real screenshots from our rider app.

The first is **Ride Options**. Here you choose *Ride Now* or *Schedule*,
and you can pick *RideShare with Female*.

The second is **Available Pools**. It shows a matching pool, the detour,
the route match, and your fare **before** you join.

The third is **Trip Progress**. After joining, you see the pool status and your co-riders,
and you can open the full route in Google Maps.

The fourth is **Schedule Ride**. You choose a pickup time,
and riders within 30 minutes of you are pooled together.

Next, we will add real payments, push notifications, and test the app on real roads in Dhaka.

---

## 9. Closing — Tahmid (9:35 – 10:00)

To sum up: **share the ride, split the fare, travel safe.**
Thank you for listening. We are happy to answer your questions.

---

## Cue card (one line per box)

| Box | Who | Remember this line |
|---|---|---|
| Title | Mahi | Share one car or CNG: pay less, fewer cars, safe for women. |
| 01–02 | Mahi | Five problems, five answers. |
| 03 | Mahi | Cheaper, safer, greener. |
| 04 | Mahi | Instant, Advance, Female-only, Best route. |
| 05 | Tahmid | Three lanes: rider black, system grey, driver yellow. |
| 06 | Tahmid | Apps → Server → Supabase; last seat goes to only one rider. |
| 07 | Mahi | 25% off for two, 35% off for three. |
| 08 | Tahmid | Ride Options, Available Pools, Trip Progress, Schedule Ride. |
| End | Tahmid | Share the ride, split the fare, travel safe. |

---

## Likely panel questions (short answers)

**How is this different from Uber or Pathao?**
They are built for one rider per trip. We are built for sharing first, with female-only pools, advance booking, and local vehicles like CNG.

**How do you stop a man from joining a female-only pool?**
The server checks the gender saved in the user's profile, not what the app sends. The database checks it again when someone joins.

**What if two people try to take the last seat at the same time?**
The join runs inside one locked database function. Only one rider gets the seat; the other sees "pool full" and gets fresh results.

**How is the fare calculated?**
A base fare plus distance and time. Then a pool discount: 25 percent with two riders, 35 percent with three. The total is split between the riders.

**Why OSRM and not only Google Maps?**
Google charges for every request. OSRM is free and open source, so we use it for most checks and ask Google for live traffic only on the best few pools.

**What if no pool matches?**
The app creates a new pool, and other riders going the same way can join it.

**What if a scheduled rider does not confirm?**
Riders who do not confirm are removed. If only one rider confirms, we try to move them into another pool instead of sending a half-empty car.
