import { NothingHere } from "@/components/site/nothing-here";

/** For an address that no layout of the site knows: nothing else brings a `<main>`. */
export default function NotFound() {
  return (
    <main>
      <NothingHere />
    </main>
  );
}
