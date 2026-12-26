# Photos and files

The user sends photos and files with a message, and Dolphin knows what is in them.

## Sub-features

- `drop`: files can be dropped anywhere in the window, on every screen, and land in the message box of the chat.
- `plus`: the plus button opens the files of the computer, or Photos, Camera and Files in the apps.
- `paste`: a copied picture can be pasted. Text that is copied with a picture of it stays text.
- `wait`: a message that is sent before its files have arrived goes by itself once they have.
- `fail`: a file that does not arrive can be tried again or taken away, and one that cannot be read is refused with the reason.
- `read`: Dolphin answers from what is in a photo, a PDF and a table.
- `keep`: pictures are there after a reload.

## Driving it with drive.mjs

Preconditions: none beyond the usual. `drive.mjs files` covers all of them on the web, and makes its own files. Run it with `WIDTH=1280 HEIGHT=850` too.

## Gotchas

- Scans need Sarvam's document reader, which the flow does not use. Upload a PDF without text to check it.
- The pickers of the phones cannot be opened here. Check Photos, Camera and Files on a phone, and say so when that was not done.
