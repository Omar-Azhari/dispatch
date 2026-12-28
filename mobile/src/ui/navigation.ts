// A deliberately small stack navigator: four screens do not need a routing library, and keeping
// native dependencies few keeps the app runnable in Expo Go.
export type Route =
  | { name: 'today' }
  | { name: 'stop'; orderId: string }
  | { name: 'shift' }
  | { name: 'review' };

export interface Nav {
  push: (r: Route) => void;
  back: () => void;
}
