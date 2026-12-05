// What changed in the latest update, shown once to everyone who used nuj before it
// (see whatsNewFor in server.js). Give each release a new id; people who've seen
// that id don't see it again. Write it for the people using nuj, not for developers.
export const LATEST_RELEASE = {
  id: '2026-12-merge',
  title: "What's new in nuj",
  items: [
    {
      title: 'Merge applications that are the same job',
      text: 'Sometimes two emails about one job each start their own application. Tick both in the table and select Merge, or open one and select "Merge with…". You choose which one to keep, and all their emails move into it.',
    },
    {
      title: 'Undo it if you change your mind',
      text: 'A merge can be undone right after, and it stays in place the next time nuj reads your emails again.',
    },
  ],
};

// The one-time re-read of everyone's emails with the new sorting (owner excepted).
// Change the id to run another one after a future change to sorting.
export const RESCAN_ID = 'rescan-2026-10-job-check';
