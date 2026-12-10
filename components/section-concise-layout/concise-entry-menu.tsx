import { Fragment } from 'react';

import {
  CHOCOLATE_PIECE_GAP,
  chocolateBlocks,
  chocolateTraySpreads,
  conciseCaption,
  conciseHref,
  visibleConcisePieces,
  type ConciseLayout,
  type ConcisePiece,
} from '@/lib/section-concise-layout';
import { cn } from '@/lib/utils';

function PieceCaption({ piece, includeOrg }: { piece: ConcisePiece; includeOrg: boolean }) {
  const caption = conciseCaption(piece);
  if (!caption) return null;
  const href = conciseHref(piece.href);
  const name = href ? (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {caption.name}
    </a>
  ) : (
    caption.name
  );
  return (
    <>
      {name}
      {includeOrg && caption.org ? (
        <span className="resume-concise-note"> — {caption.org}</span>
      ) : null}
    </>
  );
}

export function ConciseEntryMenu({
  pieces,
  layout,
}: {
  pieces: ConcisePiece[];
  layout: Exclude<ConciseLayout, 'off'>;
}) {
  const visible = visibleConcisePieces(pieces);
  if (visible.length === 0) return null;

  if (layout === 'vertical') {
    return (
      <div className="resume-concise resume-concise-vertical">
        {visible.map((piece) => (
          <p key={piece.id} className="resume-concise-line">
            <PieceCaption piece={piece} includeOrg />
          </p>
        ))}
      </div>
    );
  }

  if (layout === 'pills') {
    return (
      <div className="resume-concise resume-concise-pills">
        {visible.map((piece) => (
          <span key={piece.id} className="resume-concise-pill">
            <PieceCaption piece={piece} includeOrg />
          </span>
        ))}
      </div>
    );
  }

  if (layout === 'chocolate') {
    const blocks = chocolateBlocks(visible);
    return (
      <div className="resume-concise resume-concise-trays">
        {blocks.map((block) => {
          const row = (includeOrg: boolean) => (
            <p
              className={cn(
                'resume-concise-tray-pieces',
                chocolateTraySpreads(block.pieces.length) && 'resume-concise-tray-justified'
              )}
            >
              {block.pieces.map((piece, index) => (
                <Fragment key={piece.id}>
                  {index > 0 ? CHOCOLATE_PIECE_GAP : null}
                  <span className="resume-concise-piece">
                    <PieceCaption piece={piece} includeOrg={includeOrg} />
                  </span>
                </Fragment>
              ))}
            </p>
          );
          if (block.kind === 'tray') {
            return (
              <div key={block.id} className="resume-concise-tray">
                <p className="resume-concise-tray-name">{block.org}</p>
                {row(false)}
              </div>
            );
          }
          return <Fragment key={block.id}>{row(true)}</Fragment>;
        })}
      </div>
    );
  }

  return (
    <p className="resume-concise resume-concise-horizontal">
      {visible.map((piece, index) => (
        <span key={piece.id}>
          {index > 0 ? ' · ' : null}
          <PieceCaption piece={piece} includeOrg />
        </span>
      ))}
    </p>
  );
}
