ALTER TABLE public.gift_cards ADD COLUMN sender_sent_at timestamptz;
COMMENT ON COLUMN public.gift_cards.sender_sent_at IS 'Buyer printable email accepted by email provider; separate from recipient sent_at.';
UPDATE public.gift_cards SET sender_sent_at = sent_at WHERE delivery_method IN ('both', 'print_to_sender') AND sent_at IS NOT NULL;