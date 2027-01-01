# Operator demo on real websites

**Watch it here: https://anant-x.github.io/operator/**

`operator-real-websites-demo.mp4`: 3 min 11 s, 1080p, uncut, recorded 1 January 2027.

A live AI (gpt-6.3-astra) gets one request in plain English and chooses its own steps. No accounts are used.

1. It reads the Hong Kong government's [Chinese holiday page](https://www.gov.hk/tc/about/abouthk/holiday/2027.htm).
2. It writes the 2027 holidays that fall on a Friday or Monday, in English, on dpaste.com.
3. Operator stops and asks before publishing.
4. The list is public.

Check it yourself: [the published list](https://dpaste.com/5EVQPGTMY) against the government's [English page](https://www.gov.hk/en/about/abouthk/holiday/2027.htm). All 8 dates match. The list expires on 1 January 2028.

A script presses Show tab, Approve and reload, and opens the two pages at the end. "Model spend $0.00" on screen is not a real cost. The code is in [pull request 17](https://github.com/anant-x/operator/pull/17), commit afb2a0f, and isn't in the public release yet.
