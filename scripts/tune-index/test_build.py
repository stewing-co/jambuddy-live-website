import io
import unittest
import urllib.error
from build import build, discover, fields, index_abc

SOURCE = {'id': 'test', 'name': 'Test', 'files': ['https://example.org/tunes.abc'], 'max_files': 1}
ABC = '% collection\nM:4/4\nX:1\nT:First\nT:Alias\nK:D\nABcd|\n\nX:1\nT:Second\nK:G\nGABc|\n'


class IndexTests(unittest.TestCase):
    def test_indexes_settings_aliases_and_duplicate_x_numbers_without_scores(self):
        tunes = index_abc(ABC, SOURCE['files'][0], SOURCE)
        self.assertEqual([0, 1], [t['ordinal'] for t in tunes])
        self.assertEqual(['First', 'Alias'], tunes[0]['titles'])
        self.assertNotEqual(tunes[0]['id'], tunes[1]['id'])
        self.assertNotIn('abc', tunes[0])

    def test_discovers_only_real_same_host_abc_links(self):
        html = '<!-- <a href="hidden.abc">hidden</a> --><a href="one.abc">one</a><a href="https://other.org/two.abc">two</a><a href="tunefind">home</a>'
        self.assertEqual(['https://example.org/one.abc'], discover('https://example.org/index', html))

    def test_preserves_last_good_file_during_outage(self):
        previous = build([SOURCE], loader=lambda _: ABC.encode(), pause=lambda _: None)
        def failed(_):
            raise OSError('offline')
        updated = build([SOURCE], previous, loader=failed, pause=lambda _: None)
        self.assertEqual(previous['tunes'], updated['tunes'])
        self.assertTrue(updated['sources'][0]['stale'])

    def test_rejects_html_and_empty_first_build(self):
        with self.assertRaises(ValueError):
            index_abc('<html>home server</html>', SOURCE['files'][0], SOURCE)
        with self.assertRaises(RuntimeError):
            build([SOURCE], loader=lambda _: b'<html>Error</html>', pause=lambda _: None)

    def test_set_files_use_part_titles_when_tunes_lack_t_fields(self):
        text = ('X: 0\nT: Blackberry Steamboat\nK:\n\n\nX: 20\nP: Blackberry Quadrille\nM: 6/8\nK: D\n|:a2a ba^g:|\n\n'
                'X: 21\nP: AABB\nK: A\nABc|\n')
        tunes = index_abc(text, SOURCE['files'][0], SOURCE)
        self.assertEqual([['Blackberry Quadrille']], [t['titles'] for t in tunes])

    def test_empty_field_does_not_take_the_next_line(self):
        self.assertEqual([], fields('T:\nK: D\n', 'T'))
        self.assertEqual(['D'], fields('T:\nK: D\n', 'K'))

    def test_title_pages_and_dead_links_are_skipped_not_stale(self):
        source = dict(SOURCE, files=['https://example.org/tunes.abc', 'https://example.org/000_Title.abc',
                                     'https://example.org/gone.abc'], max_files=3)
        def loader(url):
            if url.endswith('gone.abc'):
                raise urllib.error.HTTPError(url, 404, 'Not Found', {}, io.BytesIO())
            return (ABC if url.endswith('tunes.abc') else 'X:1\nT:Book title\n').encode()
        report = build([source], loader=loader, pause=lambda _: None)['sources'][0]
        self.assertFalse(report['stale'])
        self.assertEqual([], report['failures'])
        self.assertEqual(2, len(report['skipped']))

    def test_file_that_now_has_no_tunes_drops_old_records_without_going_stale(self):
        source = dict(SOURCE, files=['https://example.org/tunes.abc', 'https://example.org/00_Title.abc'], max_files=2)
        previous = build([source], loader=lambda _: ABC.encode(), pause=lambda _: None)
        def loader(url):
            return (ABC if url.endswith('tunes.abc') else 'X:0\nT:Book title\nK:\n').encode()
        updated = build([source], previous, loader=loader, pause=lambda _: None)
        self.assertFalse(updated['sources'][0]['stale'])
        self.assertEqual({'https://example.org/tunes.abc'}, {t['url'] for t in updated['tunes']})

    def test_dead_link_that_had_tunes_keeps_them_and_stays_stale(self):
        previous = build([SOURCE], loader=lambda _: ABC.encode(), pause=lambda _: None)
        def gone(url):
            raise urllib.error.HTTPError(url, 404, 'Not Found', {}, io.BytesIO())
        updated = build([SOURCE], previous, loader=gone, pause=lambda _: None)
        self.assertTrue(updated['sources'][0]['stale'])
        self.assertEqual(previous['tunes'], updated['tunes'])

    def test_frozen_source_keeps_records_without_fetching(self):
        previous = build([SOURCE], loader=lambda _: ABC.encode(), pause=lambda _: None)
        def no_fetch(url):
            raise AssertionError('frozen source fetched ' + url)
        updated = build([dict(SOURCE, frozen=True)], previous, loader=no_fetch, pause=lambda _: None)
        self.assertEqual(previous['tunes'], updated['tunes'])
        self.assertFalse(updated['sources'][0]['stale'])

    def test_never_contacts_jc_archive(self):
        from build import fetch
        with self.assertRaises(ValueError):
            fetch('https://trillian.mit.edu/~jc/music/book/Kerr/MM1.abc')

    def test_mirrored_jc_files_link_to_github_with_stable_ids(self):
        import tempfile
        from pathlib import Path
        jc = 'https://trillian.mit.edu/~jc/music/book/'
        source = {'id': 'jc-kerr', 'name': 'Kerr', 'max_files': 2,
                  'files': [jc + 'Kerr/MM1.abc', jc + 'Kerr/MM2.abc']}
        old_abc = 'X:1\nT:Old\nK:D\nABc|\n'
        previous = {'tunes': index_abc(old_abc, jc + 'Kerr/MM1.abc', source)
                    + index_abc(old_abc, jc + 'Kerr/MM2.abc', source)}
        with tempfile.TemporaryDirectory() as mirror:
            (Path(mirror) / 'Kerr').mkdir()
            (Path(mirror) / 'Kerr/MM1.abc').write_text('X:1\nT:Mirrored\nK:G\nGAB|\n')
            out = build([dict(source, frozen=True)], previous, loader=None, jc_mirror=mirror)
        by_url = {t['url']: t for t in out['tunes']}
        mirrored = by_url['https://raw.githubusercontent.com/stewing-co/jambuddy-abc/main/sources/jc/Kerr/MM1.abc']
        self.assertEqual(['Mirrored'], mirrored['titles'])
        self.assertEqual(previous['tunes'][0]['id'], mirrored['id'])
        self.assertIn(jc + 'Kerr/MM2.abc', by_url)
        self.assertEqual(2, len(out['tunes']))
        self.assertEqual(1, out['sources'][0]['mirrored_files'])


if __name__ == '__main__':
    unittest.main()
